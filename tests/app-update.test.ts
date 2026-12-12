import { expect, mock, test } from "bun:test";
import { win32 } from "node:path";
import {
  availableAppUpdate,
  installAppUpdate,
  type AppUpdatePorts,
} from "../src/adapters/updates/app-update";

const VERSION = "0.2.0";
const REPOSITORY_URL = "https://github.com/4dantas/codebun";
const RELEASE_URL = REPOSITORY_URL + "/releases/tag/v0.2.0";
const DOWNLOAD_URL = REPOSITORY_URL + "/releases/download/v0.2.0";
const UNIX_STAGING = "/tmp/codebun-update";
const LINUX_PACKAGE = "/home/someone/.local/share/codebun/desktop";
const WINDOWS_STAGING = "C:\\Temp\\CodeBun update's ! staging";
const WINDOWS_PACKAGE = "D:\\Apps & tools\\CodeBun";
const WINDOWS_SOURCE = win32.join(WINDOWS_STAGING, "unpacked", "CodeBun");
const WORKSPACE = "/work/team project.code-workspace";
const WINDOWS_WORKSPACE = "D:\\Work & projects\\team! workspace.code-workspace";

function fakePorts(overrides: Partial<AppUpdatePorts> = {}) {
  const ports = {
    platform: "linux",
    fileExists: mock<AppUpdatePorts["fileExists"]>(() => true),
    homeDirectory: "/home/someone",
    executablePath: LINUX_PACKAGE + "/bin/bun",
    processId: 4242,
    workspace: WORKSPACE,
    fetchLatestRelease: mock<AppUpdatePorts["fetchLatestRelease"]>(
      async () => ({ tag_name: "v0.2.0", html_url: RELEASE_URL }),
    ),
    downloadFile: mock<AppUpdatePorts["downloadFile"]>(async () => {}),
    createTemporaryDirectory: mock<AppUpdatePorts["createTemporaryDirectory"]>(
      async () => UNIX_STAGING,
    ),
    removeTemporaryDirectory: mock<AppUpdatePorts["removeTemporaryDirectory"]>(
      async () => {},
    ),
    writeTextFile: mock<AppUpdatePorts["writeTextFile"]>(async () => {}),
    runInstallCommand: mock<AppUpdatePorts["runInstallCommand"]>(async () => ({
      code: 0,
      stderr: "",
    })),
    spawnDetached: mock<AppUpdatePorts["spawnDetached"]>(() => {}),
    requestQuit: mock<AppUpdatePorts["requestQuit"]>(() => {}),
  } satisfies AppUpdatePorts;
  return { ...ports, adapter: { ...ports, ...overrides } };
}

function windowsPorts(overrides: Partial<AppUpdatePorts> = {}) {
  return fakePorts({
    platform: "win32",
    executablePath: win32.join(WINDOWS_PACKAGE, "bin", "bun.exe"),
    workspace: WINDOWS_WORKSPACE,
    createTemporaryDirectory: async () => WINDOWS_STAGING,
    ...overrides,
  });
}

test("offers only a release newer than the running version", async () => {
  const { adapter } = fakePorts();
  expect(await availableAppUpdate("0.1.0", adapter)).toEqual({
    current: "0.1.0",
    latest: VERSION,
    url: RELEASE_URL,
  });
  expect(await availableAppUpdate(VERSION, adapter)).toBeUndefined();
  expect(await availableAppUpdate("0.3.0", adapter)).toBeUndefined();
});

test("offers nothing when the release lookup fails", async () => {
  const { adapter } = fakePorts({
    fetchLatestRelease: async () => {
      throw new Error("offline");
    },
  });
  expect(await availableAppUpdate("0.1.0", adapter)).toBeUndefined();
});

test.each([
  { platform: "linux" as const, executablePath: "/usr/local/bin/bun" },
  { platform: "linux" as const, executablePath: "/opt/codebun/bin/bun" },
  {
    platform: "darwin" as const,
    executablePath: "/Applications/CodeBun.app/Contents/MacOS/bun",
  },
])(
  "rejects packages outside the managed directories: $executablePath",
  async (packageLocation) => {
    const ports = fakePorts(packageLocation);
    expect(await availableAppUpdate("0.1.0", ports.adapter)).toBeUndefined();
    await expect(
      installAppUpdate(VERSION, () => {}, ports.adapter),
    ).rejects.toThrow();
    expect(ports.fetchLatestRelease).not.toHaveBeenCalled();
    expect(ports.createTemporaryDirectory).not.toHaveBeenCalled();
  },
);

test("offers updates for the managed macOS bundle and for Windows packages", async () => {
  const mac = fakePorts({
    platform: "darwin",
    homeDirectory: "/Users/someone",
    executablePath:
      "/Users/someone/Applications/CodeBun.app/Contents/MacOS/bun",
  });
  expect(await availableAppUpdate("0.1.0", mac.adapter)).toBeDefined();
  expect(
    await availableAppUpdate("0.1.0", windowsPorts().adapter),
  ).toBeDefined();
});

test("downloads and runs the Unix installer for the selected release", async () => {
  const ports = fakePorts();
  const notices = mock<(text: string) => void>();
  await installAppUpdate(VERSION, notices, ports.adapter);

  const script = UNIX_STAGING + "/install.sh";
  expect(ports.downloadFile).toHaveBeenCalledWith(
    REPOSITORY_URL + "/raw/v0.2.0/install.sh",
    script,
  );
  expect(ports.runInstallCommand).toHaveBeenCalledWith(["sh", script], {
    CODEBUN_RELEASE_URL: DOWNLOAD_URL,
    HOME: ports.adapter.homeDirectory,
  });
  expect(ports.removeTemporaryDirectory).toHaveBeenCalledWith(UNIX_STAGING);
  const [command] = ports.spawnDetached.mock.calls[0]!;
  expect(command[2]).toContain('while kill -0 "$process_id"');
  expect(command.slice(-3)).toEqual([
    "4242",
    LINUX_PACKAGE + "/codebun",
    WORKSPACE,
  ]);
  expect(ports.requestQuit).toHaveBeenCalledTimes(1);
  expect(notices).toHaveBeenCalledTimes(2);
});

test("relaunches the macOS bundle when there is no workspace", async () => {
  const launcher =
    "/Users/someone/Applications/CodeBun.app/Contents/MacOS/CodeBun";
  const ports = fakePorts({
    platform: "darwin",
    homeDirectory: "/Users/someone",
    executablePath:
      "/Users/someone/Applications/CodeBun.app/Contents/MacOS/bun",
    workspace: undefined,
  });
  await installAppUpdate(VERSION, () => {}, ports.adapter);
  const [command, options] = ports.spawnDetached.mock.calls[0]!;
  expect(command.slice(-2)).toEqual(["4242", launcher]);
  expect(options?.env?.CODEBUN_WELCOME).toBe("1");
});

test.each([
  { name: "Unix", createPorts: fakePorts, staging: UNIX_STAGING },
  { name: "Windows", createPorts: windowsPorts, staging: WINDOWS_STAGING },
])(
  "keeps $name open and removes staging when downloading fails",
  async ({ createPorts, staging }) => {
    const ports = createPorts({
      downloadFile: async () => {
        throw new Error("HTTP 404");
      },
    });
    await expect(
      installAppUpdate(VERSION, () => {}, ports.adapter),
    ).rejects.toThrow("HTTP 404");
    expect(ports.runInstallCommand).not.toHaveBeenCalled();
    expect(ports.spawnDetached).not.toHaveBeenCalled();
    expect(ports.requestQuit).not.toHaveBeenCalled();
    expect(ports.removeTemporaryDirectory).toHaveBeenCalledWith(staging);
  },
);

test("reports the last line of installer stderr and keeps the app open", async () => {
  const ports = fakePorts({
    runInstallCommand: async () => ({
      code: 22,
      stderr: "Retrying\r\ncould not download package\r\n",
    }),
  });
  const notices = mock<(text: string) => void>();
  await expect(
    installAppUpdate(VERSION, notices, ports.adapter),
  ).rejects.toThrow(/^(?!.*Retrying).*could not download package$/);
  expect(notices).toHaveBeenCalledTimes(1);
  expect(ports.spawnDetached).not.toHaveBeenCalled();
  expect(ports.requestQuit).not.toHaveBeenCalled();
  expect(ports.removeTemporaryDirectory).toHaveBeenCalledWith(UNIX_STAGING);
});

test("extracts and verifies the Windows archive before requesting close", async () => {
  const steps: string[] = [];
  const ports = windowsPorts({
    downloadFile: async (url, destination) => {
      expect(url).toBe(DOWNLOAD_URL + "/CodeBun-windows-x64.zip");
      expect(destination).toBe(
        win32.join(WINDOWS_STAGING, "CodeBun-windows-x64.zip"),
      );
      steps.push("download");
    },
    runInstallCommand: async (command, env) => {
      expect(command[0]).toBe("powershell.exe");
      expect(command.at(-1)).toContain(
        "Expand-Archive -LiteralPath $env:CODEBUN_UPDATE_ARCHIVE",
      );
      expect(command.at(-1)).toContain("-ErrorAction Stop");
      expect(env).toEqual({
        CODEBUN_UPDATE_ARCHIVE: win32.join(
          WINDOWS_STAGING,
          "CodeBun-windows-x64.zip",
        ),
        CODEBUN_UPDATE_UNPACKED: win32.join(WINDOWS_STAGING, "unpacked"),
      });
      steps.push("extract");
      return { code: 0, stderr: "" };
    },
    fileExists: (path) => {
      if (path === win32.join(WINDOWS_SOURCE, "CodeBun.cmd"))
        steps.push("verify launcher");
      return true;
    },
    spawnDetached: () => {
      steps.push("start helper");
    },
    requestQuit: () => {
      steps.push("request close");
    },
  });
  await installAppUpdate(VERSION, () => {}, ports.adapter);
  expect(steps).toEqual([
    "download",
    "extract",
    "verify launcher",
    "start helper",
    "request close",
  ]);
  expect(ports.removeTemporaryDirectory).not.toHaveBeenCalled();
});

test("puts Windows paths in the helper environment and handles robocopy failures", async () => {
  const ports = windowsPorts();
  await installAppUpdate(VERSION, () => {}, ports.adapter);
  const [helper, script] = ports.writeTextFile.mock.calls[0]!;
  expect(helper).toBe(win32.join(WINDOWS_STAGING, "update.cmd"));
  expect(ports.spawnDetached).toHaveBeenCalledWith(
    ["cmd.exe", "/d", "/v:off", "/c", ".\\update.cmd"],
    {
      cwd: WINDOWS_STAGING,
      env: {
        CODEBUN_WELCOME: undefined,
        CODEBUN_WORKSPACE: undefined,
        CODEBUN_LAUNCH_DIR: undefined,
        CODEBUN_UPDATE_SOURCE: WINDOWS_SOURCE,
        CODEBUN_UPDATE_TARGET: WINDOWS_PACKAGE,
        CODEBUN_UPDATE_STAGING: WINDOWS_STAGING,
        CODEBUN_UPDATE_PROCESS_ID: "4242",
        CODEBUN_UPDATE_WORKSPACE: WINDOWS_WORKSPACE,
      },
    },
  );
  for (const path of [WINDOWS_STAGING, WINDOWS_PACKAGE, WINDOWS_WORKSPACE])
    expect(script).not.toContain(path);
  expect(script).not.toContain("4242");
  expect(script).not.toContain("Expand-Archive");
  expect(script).toContain("Get-Process -Id $env:CODEBUN_UPDATE_PROCESS_ID");
  expect(script).toContain("Wait-Process");
  expect(script).toContain(
    'robocopy "%CODEBUN_UPDATE_SOURCE%" "%CODEBUN_UPDATE_TARGET%" /E',
  );
  expect(script).toContain("if errorlevel 8 goto copyFailed");
  expect(script.indexOf("if errorlevel 8 goto copyFailed")).toBeLessThan(
    script.indexOf('start ""'),
  );
  expect(script).toContain(
    ':copyFailed\r\n>>"%CODEBUN_UPDATE_STAGING%\\update.log" echo Robocopy failed',
  );
  expect(script).toContain("if defined CODEBUN_UPDATE_WORKSPACE (");
  expect(script).toContain(
    '"%CODEBUN_UPDATE_TARGET%\\CodeBun.cmd" "%CODEBUN_UPDATE_WORKSPACE%"',
  );
  expect(script).toContain(
    '(goto) 2>nul & rmdir /s /q "%CODEBUN_UPDATE_STAGING%"',
  );
});

test.each([
  { code: 1, reason: "invalid archive" },
  { code: 0, reason: "CodeBun.cmd" },
])(
  "removes staging and keeps Windows open when preparation fails: $reason",
  async ({ code, reason }) => {
    const ports = windowsPorts({
      fileExists: (path) => path === win32.join(WINDOWS_PACKAGE, "CodeBun.cmd"),
      runInstallCommand: async () => ({ code, stderr: "invalid archive\n" }),
    });
    await expect(
      installAppUpdate(VERSION, () => {}, ports.adapter),
    ).rejects.toThrow(reason);
    expect(ports.writeTextFile).not.toHaveBeenCalled();
    expect(ports.spawnDetached).not.toHaveBeenCalled();
    expect(ports.requestQuit).not.toHaveBeenCalled();
    expect(ports.removeTemporaryDirectory).toHaveBeenCalledWith(
      WINDOWS_STAGING,
    );
  },
);
