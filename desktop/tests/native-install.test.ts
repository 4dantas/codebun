import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxEntry } from "../scripts/linux-entry";
import { bundleApp, bundleHost } from "../scripts/bundle";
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

test("the app folder holds bun, the host bundles, the interface and the remote page, in the runtime's layout", async () => {
  const root = await directory();
  const binary = join(root, "codebun-ui-release");
  await writeFile(binary, "ELF");
  const assets = join(root, "assets");
  await mkdir(join(assets, "icons"), { recursive: true });
  await writeFile(join(assets, "icons/x.svg"), "<svg/>");
  const remote = join(root, "dist");
  await mkdir(join(remote, "assets"), { recursive: true });
  await writeFile(join(remote, "remote.html"), "<html/>");
  await writeFile(join(remote, "assets/remote.js"), "js");
  const bundlePath = join(root, "build/CodeBun");
  const bundled: string[] = [];
  await bundleApp(bundlePath, { ui: binary, remote, assets, host: async (outdir) => { bundled.push(outdir); } });
  const app = join(bundlePath, "Resources/app");
  expect(bundled).toEqual([`${bundlePath}.tmp/Resources/app/bun`]);
  expect((await stat(join(bundlePath, "bin/bun"))).mode & 0o111).toBe(0o111);
  expect(JSON.parse(await readFile(join(bundlePath, "Resources/version.json"), "utf8")).channel).toBe("stable");
  expect(existsSync(join(app, "bun/pdf-data/cmaps"))).toBe(true);
  expect(await readFile(join(app, "native/codebun-ui"), "utf8")).toBe("ELF");
  expect((await stat(join(app, "native/codebun-ui"))).mode & 0o111).toBe(0o111);
  expect(await readFile(join(app, "native/assets/icons/x.svg"), "utf8")).toBe("<svg/>");
  expect(await readFile(join(app, "remote/remote.html"), "utf8")).toBe("<html/>");
  expect(await readFile(join(app, "remote/assets/remote.js"), "utf8")).toBe("js");
  await expect(bundleApp(bundlePath, { ui: join(root, "missing"), remote, assets, host: async () => {} })).rejects.toThrow();
  expect(await readFile(join(app, "native/codebun-ui"), "utf8")).toBe("ELF");
  expect(existsSync(`${bundlePath}.tmp`)).toBe(false);
});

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
