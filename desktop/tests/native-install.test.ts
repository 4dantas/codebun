import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { linuxEntry } from "../scripts/linux-entry";
import { bundleApp, bundleHost, nativeAssets } from "../scripts/bundle";
import { buildLauncher } from "../scripts/package-rpm";

const linux = process.platform === "linux" ? test : test.skip;
const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});
const directory = async () => {
  const path = await mkdtemp(join(tmpdir(), "codebun-native-install-"));
  temporary.push(path);
  return path;
};
const executable = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  await chmod(path, 0o755);
};

const packageLayouts = [
  {
    platform: "linux",
    name: "CodeBun",
    launcher: "codebun",
    runtime: "bin/bun",
    resources: "Resources",
    interfaceExecutable: "codebun-ui",
  },
  {
    platform: "darwin",
    name: "CodeBun.app",
    launcher: "Contents/MacOS/CodeBun",
    runtime: "Contents/MacOS/bun",
    resources: "Contents/Resources",
    interfaceExecutable: "codebun-ui",
  },
  {
    platform: "win32",
    name: "CodeBun",
    launcher: "CodeBun.cmd",
    runtime: "bin/bun.exe",
    resources: "Resources",
    interfaceExecutable: "codebun-ui.exe",
  },
] as const;

const probeHost = async (hostDirectory: string) => {
  await writeFile(
    join(hostDirectory, "native.js"),
    `
console.log(JSON.stringify({
  arguments: process.argv.slice(2),
  runtime: process.execPath,
  ui: process.env.CODEBUN_UI_BIN,
}));
process.exit(17);
`,
  );
};

async function createBundleInputs(
  root: string,
  interfaceExecutable = "codebun-ui-release",
) {
  const ui = join(root, interfaceExecutable);
  await writeFile(ui, "release executable");
  await writeFile(join(root, "codebun-launcher.exe"), "graphical launcher");
  const remote = join(root, "dist");
  await mkdir(join(remote, "assets"), { recursive: true });
  await writeFile(join(remote, "remote.html"), "<html/>");
  await writeFile(join(remote, "assets/remote.js"), "js");
  return { ui, remote, host: probeHost, runtime: process.execPath };
}

for (const layout of packageLayouts) {
  test(`${layout.platform} bundle includes the runtime, executable and resources at their distribution paths`, async () => {
    const root = await directory();
    const bundlePath = join(root, "build", layout.name);
    await bundleApp(bundlePath, {
      ...(await createBundleInputs(root, layout.interfaceExecutable)),
      platform: layout.platform,
    });
    const resources = join(bundlePath, layout.resources);
    const app = join(resources, "app");
    const runtime = join(bundlePath, layout.runtime);
    const launcher = join(bundlePath, layout.launcher);
    const packagedInterface = join(app, "native", layout.interfaceExecutable);
    expect((await stat(runtime)).size).toBe(
      (await stat(process.execPath)).size,
    );
    expect(existsSync(launcher)).toBe(true);
    expect(await readFile(packagedInterface, "utf8")).toBe(
      "release executable",
    );
    if (process.platform !== "win32") {
      expect((await stat(bundlePath)).mode & 0o777).toBe(0o755);
      for (const path of [runtime, launcher, packagedInterface])
        expect((await stat(path)).mode & 0o111).toBe(0o111);
    }
    expect(
      JSON.parse(await readFile(join(resources, "version.json"), "utf8")),
    ).toMatchObject({
      identifier: "dev.codebun.desktop",
      channel: "stable",
    });
    for (const file of [
      "native.js",
      "pdf-data/cmaps",
      "pdf-data/standard_fonts",
    ])
      expect(existsSync(join(app, "bun", file))).toBe(true);
    for (const asset of [
      "icons/X.svg",
      "icons/X.active.svg",
      "icon-packs/solar.json",
      "icons/LICENSES.txt",
      "providers/openai.svg",
    ])
      expect(await readFile(join(app, "native/assets", asset))).toEqual(
        await readFile(join(nativeAssets, asset)),
      );
    expect(await readFile(join(app, "remote/remote.html"), "utf8")).toBe(
      "<html/>",
    );
    expect(await readFile(join(app, "remote/assets/remote.js"), "utf8")).toBe(
      "js",
    );
    if (layout.platform === "darwin") {
      const plist = await readFile(
        join(bundlePath, "Contents/Info.plist"),
        "utf8",
      );
      expect(plist).toContain(
        "<key>CFBundleExecutable</key>\n  <string>CodeBun</string>",
      );
      expect(plist).toContain(
        "<key>CFBundlePackageType</key>\n  <string>APPL</string>",
      );
      expect(plist).toContain(
        "<key>CFBundleIdentifier</key>\n  <string>dev.codebun.desktop</string>",
      );
    }
    if (layout.platform === "win32") {
      expect(await readFile(join(bundlePath, "CodeBun.exe"), "utf8")).toBe("graphical launcher");
      const command = await readFile(launcher, "utf8");
      expect(command).toContain(
        'set "CODEBUN_UI_BIN=%~dp0Resources\\app\\native\\codebun-ui.exe"',
      );
      expect(command).toContain(
        '"%~dp0bin\\bun.exe" "%~dp0Resources\\app\\bun\\native.js" %*',
      );
    }
  });

  const canRunLauncher =
    layout.platform === "win32"
      ? process.platform === "win32"
      : process.platform === "linux" ||
        (process.platform === "darwin" && layout.platform === "darwin");
  test.if(canRunLauncher)(
    `${layout.platform} launcher uses bundled Bun from a relocated package and preserves the arguments`,
    async () => {
      const root = await realpath(await directory());
      const bundlePath = join(root, layout.name);
      await bundleApp(bundlePath, {
        ...(await createBundleInputs(root)),
        platform: layout.platform,
      });
      const relocatedPackage = join(root, `Relocated & launch! ${layout.name}`);
      await rename(bundlePath, relocatedPackage);
      const launcher = join(relocatedPackage, layout.launcher);
      const workspace = "Work & space!.code-workspace";
      const launchCommand =
        layout.platform === "win32"
          ? [
              process.env.ComSpec ?? "cmd.exe",
              "/d",
              "/c",
              "%CODEBUN_TEST_LAUNCH_COMMAND%",
            ]
          : [launcher, workspace, "--flag"];
      const launch = Bun.spawn(launchCommand, {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CODEBUN_UI_BIN: undefined,
          CODEBUN_TEST_LAUNCH_COMMAND: `"${launcher}" "${workspace}" --flag`,
        },
      });
      const [exitCode, output, diagnostics] = await Promise.all([
        launch.exited,
        new Response(launch.stdout).text(),
        new Response(launch.stderr).text(),
      ]);
      expect(diagnostics).toBe("");
      expect(exitCode).toBe(17);
      const launched = JSON.parse(output);
      expect(launched.arguments).toEqual([workspace, "--flag"]);
      expect(await realpath(launched.runtime)).toBe(
        await realpath(join(relocatedPackage, layout.runtime)),
      );
      if (layout.platform === "win32")
        expect(launched.ui).toBe(
          join(
            relocatedPackage,
            layout.resources,
            "app/native",
            layout.interfaceExecutable,
          ),
        );
    },
  );
}

test("Windows packaging uses the specified Bun executable", async () => {
  const root = await directory();
  const inputs = await createBundleInputs(root);
  const runtime = join(root, "bun.exe");
  const bundlePath = join(root, "CodeBun");
  await writeFile(runtime, "Windows Bun");
  await bundleApp(bundlePath, { ...inputs, platform: "win32", runtime });
  expect(await readFile(join(bundlePath, "bin/bun.exe"), "utf8")).toBe("Windows Bun");
});

test.if(process.platform !== "win32")("a Windows cross-build requires an explicit runtime", async () => {
  const root = await directory();
  const inputs = await createBundleInputs(root);
  await expect(
    bundleApp(join(root, "CodeBun"), { ...inputs, platform: "win32", runtime: undefined }),
  ).rejects.toThrow("bun.exe");
});

test("a failed bundle preserves the previous package and removes staging files", async () => {
  const root = await directory();
  const buildDirectory = join(root, "build");
  const bundlePath = join(buildDirectory, "CodeBun");
  const inputs = await createBundleInputs(root);
  await mkdir(bundlePath, { recursive: true });
  const previousBundleFile = join(bundlePath, "previous");
  await writeFile(previousBundleFile, "previous package");
  await expect(
    bundleApp(bundlePath, {
      ...inputs,
      ui: join(root, "missing"),
      platform: "linux",
    }),
  ).rejects.toThrow();
  expect(await readFile(previousBundleFile, "utf8")).toBe("previous package");
  expect(await readdir(buildDirectory)).toEqual(["CodeBun"]);
  await bundleApp(bundlePath, { ...inputs, platform: "linux" });
  expect(existsSync(previousBundleFile)).toBe(false);
  expect(await readdir(buildDirectory)).toEqual(["CodeBun"]);
});

test.each(["--out", "--ui"])(
  "bundle rejects an empty %s before building",
  async (flag) => {
    const command = resolve(import.meta.dirname, "../scripts/bundle.ts");
    const packageBuild = Bun.spawn([process.execPath, command, `${flag}=`], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const diagnostics = await new Response(packageBuild.stderr).text();
    expect(await packageBuild.exited).toBe(1);
    expect(diagnostics).toContain(`Informe um caminho com ${flag}=.`);
  },
);

test("the host, the MCP bridge and the storage worker bundle into files of their own", async () => {
  const outdir = await directory();
  await bundleHost(outdir);
  const text = await readFile(join(outdir, "native.js"), "utf8");
  expect(text).toContain("codebun-ui");
  expect(text).not.toContain('require("jsonc-parser")');
  expect(existsSync(join(outdir, "bridge.js"))).toBe(true);
  expect(existsSync(join(outdir, "storage-worker.js"))).toBe(true);
}, 60_000);

linux("the entry starts the host with the app's bun and sets the window class", async () => {
  const root = await directory();
  const app = join(root, "app");
  const report = join(root, "report");
  await executable(join(app, "bin/bun"), `#!/bin/sh\nprintf '%s|%s|%s' "$CODEBUN_UI_APP_ID" "$CODEBUN_WORKSPACE" "$*" > "${report}"\n`);
  const launcherPath = join(app, "codebun");
  await executable(launcherPath, linuxEntry(app));
  const run = async (env: Record<string, string> = {}) => {
    const child = Bun.spawn([launcherPath, "/srv/project"], { cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root, ...env }, stdout: "ignore", stderr: "ignore" });
    expect(await child.exited).toBe(0);
    return readFile(report, "utf8");
  };
  const script = join(app, "Resources/app/bun/native.js");
  expect(await run()).toBe(`CodeBun|/srv/project|${script} /srv/project`);
  expect(await run({ CODEBUN_UI_APP_ID: "Other" })).toStartWith("Other|");
  expect(() => linuxEntry("/a$b")).toThrow();
  expect(buildLauncher()).toContain('exec "/opt/codebun/bin/bun" "/opt/codebun/Resources/app/bun/native.js"');
});
