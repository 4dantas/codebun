import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as NativeHost from "../src/host/native";

async function requestInitialSnapshot() {
  const snapshotTimeoutMs = 30_000;
  setTimeout(() => process.exit(1), snapshotTimeoutMs).unref();
  console.log(JSON.stringify({ id: 1, command: "ready" }));
  for await (const line of console) {
    const message = JSON.parse(line);
    if (message.id === 1) {
      assert.ok(message.result?.snapshot, message.error ?? "Missing initial snapshot");
      return;
    }
  }
  throw new Error("The host closed before sending the initial snapshot");
}

async function verifyWindowsLauncher(resources: string, stateDirectory: string) {
  const relocated = join(stateDirectory, "Área de teste & CodeBun!");
  const host = join(relocated, "Resources/app/bun");
  const native = join(relocated, "Resources/app/native");
  const launcher = join(relocated, "CodeBun.exe");
  const runtime = join(relocated, "bin/bun.exe");
  const report = join(stateDirectory, "report.json");
  for (const folder of [host, native, join(relocated, "bin")])
    await mkdir(folder, { recursive: true });
  await copyFile(join(resources, "../CodeBun.exe"), launcher);
  await copyFile(process.execPath, runtime);
  await writeFile(join(native, "codebun-ui.exe"), "");
  await writeFile(join(host, "native.js"), `
    await Bun.write(process.argv[2], JSON.stringify([process.execPath, ...process.argv.slice(3)]));
  `);
  const workspace = "Projeto com espaços & ação!.code-workspace";
  const child = Bun.spawn([launcher, report, workspace, "--flag"], { cwd: stateDirectory });
  assert.equal(await child.exited, 0);
  const deadline = Date.now() + 10_000;
  while (!(await Bun.file(report).size) && Date.now() < deadline) await Bun.sleep(50);
  const [launchedRuntime, ...launcherArguments] = await Bun.file(report).json();
  assert.equal(await realpath(launchedRuntime), await realpath(runtime));
  assert.deepEqual(launcherArguments, [workspace, "--flag"]);
  console.log("CodeBun.exe: bundled runtime and workspace arguments verified");
}

async function verifyDesktopPackage(resources: string) {
  const stateDirectory = await mkdtemp(join(await realpath(tmpdir()), "codebun-package-"));
  try {
    process.env.CODEBUN_STATE_DIR = stateDirectory;
    process.env.CODEBUN_NO_UPDATE = "1";
    if (process.platform === "win32") await verifyWindowsLauncher(resources, stateDirectory);
    const hostPath = join(resources, "app/bun/native.js");
    const host: typeof NativeHost = await import(pathToFileURL(hostPath).href);
    const nativeInterface = host.defaultInterface({});
    const binaryName = process.platform === "win32" ? "codebun-ui.exe" : "codebun-ui";
    assert.equal(nativeInterface.command[0], join(resources, "app/native", binaryName));
    const version = JSON.parse(await readFile(join(resources, "version.json"), "utf8")).version;
    const nativeVersion = Bun.spawnSync([...nativeInterface.command, "--version"], { stderr: "inherit" });
    assert.equal(nativeVersion.exitCode, 0);
    assert.equal(nativeVersion.stdout.toString().trim().split(/\s+/).at(-1), version);
    const exitCode = Promise.withResolvers<number>();
    await host.launchNative([], { ...process.env, CODEBUN_WELCOME: "1" }, (stopActivation) =>
      host.startNative({
        exit: exitCode.resolve,
        stopActivation,
        ui: { command: [process.execPath, import.meta.path, "--ready"], restarts: 0 },
      }),
    );
    assert.equal(await exitCode.promise, 0);
    console.log(`CodeBun ${version}: native executable and packaged host verified`);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--ready") {
  await requestInitialSnapshot();
  process.exit(0);
}
await verifyDesktopPackage(resolve(process.argv[2]!));
