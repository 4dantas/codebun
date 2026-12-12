import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

async function verifyDesktopPackage(resources: string) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "codebun-package-"));
  try {
    process.env.CODEBUN_STATE_DIR = stateDirectory;
    process.env.CODEBUN_NO_UPDATE = "1";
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
