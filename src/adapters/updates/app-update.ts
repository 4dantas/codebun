import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import type { AppUpdate } from "../../domain/updates";
import { errorMessage } from "../../domain/types";
import { t } from "../../i18n/core";
import { run, spawnDetachedProcess, type RunOptions } from "../process/process";
import { githubRelease } from "./github-release";
import { isNewerVersion } from "./updates";

const APP_REPOSITORY = "4dantas/codebun";
const RELEASES = githubRelease(APP_REPOSITORY);
const INSTALL_SCRIPT = "install.sh";
const WINDOWS_ARCHIVE = "CodeBun-windows-x64.zip";
const WINDOWS_UPDATE_HELPER = "update.cmd";
const RELEASE_LOOKUP_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 300_000;
const INSTALL_OUTPUT_LIMIT_BYTES = 64 * 1024;
const PACKAGED_LAYOUTS = {
  linux: {
    runtime: "bin/bun",
    launcher: "codebun",
    managedDirectory: ".local/share/codebun/desktop",
  },
  darwin: {
    runtime: "Contents/MacOS/bun",
    launcher: "Contents/MacOS/CodeBun",
    managedDirectory: "Applications/CodeBun.app",
  },
  win32: {
    runtime: "bin\\bun.exe",
    launcher: "CodeBun.cmd",
    managedDirectory: undefined,
  },
};

export interface LatestRelease {
  tag_name?: string;
  html_url?: string;
}

export interface AppUpdatePorts {
  platform: NodeJS.Platform;
  fileExists(path: string): boolean;
  homeDirectory: string;
  executablePath: string;
  processId: number;
  workspace?: string;
  fetchLatestRelease(): Promise<LatestRelease>;
  downloadFile(url: string, destination: string): Promise<void>;
  createTemporaryDirectory(): Promise<string>;
  removeTemporaryDirectory(path: string): Promise<void>;
  writeTextFile(path: string, text: string): Promise<void>;
  runInstallCommand(
    command: string[],
    env?: RunOptions["env"],
  ): Promise<{
    code: number;
    stderr: string;
    timedOut?: boolean;
  }>;
  spawnDetached(
    command: string[],
    options?: Pick<RunOptions, "cwd" | "env">,
  ): void;
  requestQuit(): void;
}

async function fetchLatestRelease(): Promise<LatestRelease> {
  const response = await fetch(RELEASES.latest, {
    signal: AbortSignal.timeout(RELEASE_LOOKUP_TIMEOUT_MS),
    headers: { accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<LatestRelease>;
}

async function downloadFile(url: string, destination: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  await Bun.write(destination, response);
}

export function realAppUpdatePorts(
  requestQuit: () => void,
  workspace?: string,
): AppUpdatePorts {
  return {
    platform: process.platform,
    fileExists: existsSync,
    homeDirectory: homedir(),
    executablePath: process.execPath,
    processId: process.pid,
    workspace,
    fetchLatestRelease,
    downloadFile,
    createTemporaryDirectory: () => mkdtemp(join(tmpdir(), "codebun-update-")),
    removeTemporaryDirectory: (directory) =>
      rm(directory, { recursive: true, force: true }),
    writeTextFile: writeFile,
    runInstallCommand: (command, env) =>
      run(command, {
        env,
        timeoutMs: INSTALL_TIMEOUT_MS,
        maxOutput: INSTALL_OUTPUT_LIMIT_BYTES,
        keep: "tail",
      }),
    spawnDetached: spawnDetachedProcess,
    requestQuit,
  };
}

function updatePackage(ports: AppUpdatePorts) {
  const layout =
    PACKAGED_LAYOUTS[ports.platform as keyof typeof PACKAGED_LAYOUTS];
  if (!layout) return undefined;
  const paths = ports.platform === "win32" ? win32 : posix;
  const executable = paths.normalize(ports.executablePath);
  const runtimeSuffix = paths.sep + layout.runtime;
  if (!paths.isAbsolute(executable) || !executable.endsWith(runtimeSuffix))
    return undefined;
  const directory = paths.resolve(executable.slice(0, -layout.runtime.length));
  if (
    layout.managedDirectory &&
    paths.join(ports.homeDirectory, layout.managedDirectory, layout.runtime) !==
      executable
  )
    return undefined;
  const launcher = paths.join(directory, layout.launcher);
  return ports.fileExists(launcher) ? { directory, launcher } : undefined;
}

export async function availableAppUpdate(
  current: string,
  ports: AppUpdatePorts,
): Promise<AppUpdate | undefined> {
  if (!updatePackage(ports)) return undefined;
  const release = await ports.fetchLatestRelease().catch(() => undefined);
  const tag = release?.tag_name;
  const latest = tag?.startsWith("v") ? tag.slice(1) : undefined;
  return latest && release?.html_url && isNewerVersion(latest, current)
    ? { current, latest, url: release.html_url }
    : undefined;
}

function relaunchCommand(
  launcher: string,
  processId: number,
  workspace?: string,
) {
  const waitForExit =
    'process_id=$1; shift; while kill -0 "$process_id" 2>/dev/null; do sleep 0.2; done; exec "$@"';
  return [
    "sh",
    "-c",
    waitForExit,
    "sh",
    String(processId),
    launcher,
    ...(workspace ? [workspace] : []),
  ];
}

function windowsUpdateScript() {
  return [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    'powershell.exe -NoProfile -NonInteractive -Command "try { $hostProcess = Get-Process -Id $env:CODEBUN_UPDATE_PROCESS_ID -ErrorAction SilentlyContinue; if ($hostProcess) { $hostProcess | Wait-Process -ErrorAction Stop }; exit 0 } catch { exit 1 }"',
    "if errorlevel 1 goto waitFailed",
    'robocopy "%CODEBUN_UPDATE_SOURCE%" "%CODEBUN_UPDATE_TARGET%" /E /R:2 /W:1 >nul',
    "if errorlevel 8 goto copyFailed",
    "if defined CODEBUN_UPDATE_WORKSPACE (",
    '  start "" /D "%CODEBUN_UPDATE_TARGET%" "%CODEBUN_UPDATE_TARGET%\\CodeBun.cmd" "%CODEBUN_UPDATE_WORKSPACE%"',
    ") else (",
    '  start "" /D "%CODEBUN_UPDATE_TARGET%" "%CODEBUN_UPDATE_TARGET%\\CodeBun.cmd"',
    ")",
    'cd /d "%SystemRoot%"',
    '(goto) 2>nul & rmdir /s /q "%CODEBUN_UPDATE_STAGING%"',
    ":waitFailed",
    '>>"%CODEBUN_UPDATE_STAGING%\\update.log" echo Could not wait for CodeBun to exit.',
    "exit /b 1",
    ":copyFailed",
    '>>"%CODEBUN_UPDATE_STAGING%\\update.log" echo Robocopy failed with exit code %errorlevel%.',
    "exit /b 1",
    "",
  ].join("\r\n");
}

async function requireInstallCommand(
  ports: AppUpdatePorts,
  command: string[],
  env: RunOptions["env"],
) {
  const { code, stderr, timedOut } = await ports.runInstallCommand(
    command,
    env,
  );
  if (code === 0 && !timedOut) return;
  const lastLine = stderr.trim().split(/\r?\n/).pop();
  throw new Error(
    lastLine ||
      (timedOut ? "installation command timed out" : `exit code ${code}`),
  );
}

function relaunchEnvironment(workspace?: string): RunOptions["env"] {
  return {
    CODEBUN_WELCOME: workspace ? undefined : "1",
    CODEBUN_WORKSPACE: undefined,
    CODEBUN_LAUNCH_DIR: undefined,
  };
}

async function installOnUnix(
  ports: AppUpdatePorts,
  launcher: string,
  tag: string,
) {
  const staging = await ports.createTemporaryDirectory();
  try {
    const script = posix.join(staging, INSTALL_SCRIPT);
    await ports.downloadFile(
      `https://github.com/${APP_REPOSITORY}/raw/${tag}/${INSTALL_SCRIPT}`,
      script,
    );
    await requireInstallCommand(ports, ["sh", script], {
      CODEBUN_RELEASE_URL: RELEASES.downloads + tag,
      HOME: ports.homeDirectory,
    });
  } finally {
    await ports.removeTemporaryDirectory(staging).catch(() => {});
  }
  ports.spawnDetached(
    relaunchCommand(launcher, ports.processId, ports.workspace),
    { env: relaunchEnvironment(ports.workspace) },
  );
}

async function extractWindowsArchive(
  ports: AppUpdatePorts,
  staging: string,
  tag: string,
) {
  const archive = win32.join(staging, WINDOWS_ARCHIVE);
  const unpacked = win32.join(staging, "unpacked");
  await ports.downloadFile(
    `${RELEASES.downloads}${tag}/${WINDOWS_ARCHIVE}`,
    archive,
  );
  await requireInstallCommand(
    ports,
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Expand-Archive -LiteralPath $env:CODEBUN_UPDATE_ARCHIVE -DestinationPath $env:CODEBUN_UPDATE_UNPACKED -Force -ErrorAction Stop",
    ],
    {
      CODEBUN_UPDATE_ARCHIVE: archive,
      CODEBUN_UPDATE_UNPACKED: unpacked,
    },
  );
  const source = win32.join(unpacked, "CodeBun");
  if (!ports.fileExists(win32.join(source, PACKAGED_LAYOUTS.win32.launcher)))
    throw new Error(t("appUpdate.missingWindowsLauncher"));
  return source;
}

async function installOnWindows(
  ports: AppUpdatePorts,
  directory: string,
  tag: string,
) {
  const staging = await ports.createTemporaryDirectory();
  try {
    const source = await extractWindowsArchive(ports, staging, tag);
    await ports.writeTextFile(
      win32.join(staging, WINDOWS_UPDATE_HELPER),
      windowsUpdateScript(),
    );
    ports.spawnDetached(
      ["cmd.exe", "/d", "/v:off", "/c", `.\\${WINDOWS_UPDATE_HELPER}`],
      {
        cwd: staging,
        env: {
          ...relaunchEnvironment(ports.workspace),
          CODEBUN_UPDATE_SOURCE: source,
          CODEBUN_UPDATE_TARGET: directory,
          CODEBUN_UPDATE_STAGING: staging,
          CODEBUN_UPDATE_PROCESS_ID: String(ports.processId),
          CODEBUN_UPDATE_WORKSPACE: ports.workspace ?? "",
        },
      },
    );
  } catch (error) {
    await ports.removeTemporaryDirectory(staging).catch(() => {});
    throw error;
  }
}

export async function installAppUpdate(
  latest: string,
  say: (text: string) => void,
  ports: AppUpdatePorts,
  restartWhenIdle: (restart: () => void) => void = (restart) => restart(),
) {
  const appPackage = updatePackage(ports);
  if (!appPackage) throw new Error(t("appUpdate.unavailable"));
  const tag = encodeURIComponent(`v${latest}`);
  say(t("appUpdate.updating", { version: latest }));
  try {
    if (ports.platform === "win32")
      await installOnWindows(ports, appPackage.directory, tag);
    else await installOnUnix(ports, appPackage.launcher, tag);
  } catch (error) {
    throw new Error(t("appUpdate.failed", { reason: errorMessage(error) }));
  }
  restartWhenIdle(() => {
    say(t("appUpdate.readyToRestart", { version: latest }));
    ports.requestQuit();
  });
}
