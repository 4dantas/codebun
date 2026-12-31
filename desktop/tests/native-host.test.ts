import { agentManifests } from "../../src/adapters/engines/manifest";
import { slashCommandCatalog } from "../../src/presentation/commands/slash-commands";
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { copyFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { startNative } from "../src/host/native";
import { createNativeWindow, nativeFrameKey } from "../src/host/windows/native-window";
import { themes } from "../src/contracts/themes";
import { bundleHost } from "../scripts/bundle";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

async function nativeWindow(env: Record<string, string> = {}, command?: string[]) {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  const interfaceReportPath = join(harness.directory, "ui.json");
  const picked = join(harness.repo, "picked.txt");
  writeFileSync(picked, "x");
  const statePath = join(harness.directory, "state/db");
  const store = new Store(statePath);
  store.setPreference("engine-connected:claude", "1");
  store.setPreference("engine", "claude");
  store.close();
  const closed = Promise.withResolvers<number>();
  const window = await createNativeWindow(
    { welcome: false, workspace: harness.repo },
    { version: "0.1.0", invocation: { command: "true", args: [] }, newWindow: () => {} },
    closed.resolve,
    {
      command: command ?? [process.execPath, join(import.meta.dir, "fixtures/native-ui.ts"), interfaceReportPath, picked],
      env,
      host: {
        native: fakeAdapters(),
        statePath,
        plugins: [],
        rtk: { executable: null, home: join(harness.directory, "home") },
        browser: { executable: null, home: join(harness.directory, "home") },
        codegraph: { executable: null, home: join(harness.directory, "home") },
        notifications: undefined,
      },
    },
  );
  expect(await closed.promise).toBe(window.id);
  await window.dispose();
  const frame = new Store(statePath);
  cleanup.push(async () => frame.close());
  return {
    seen: command ? undefined : JSON.parse(readFileSync(interfaceReportPath, "utf8")),
    picked,
    frame: frame.preference(nativeFrameKey),
  };
}

test("the native interface reaches the real host over its stdin and stdout", async () => {
  const { seen, picked, frame } = await nativeWindow();
  expect(seen).toEqual({
    themeCatalogs: [themes],
    slashCatalogs: [slashCommandCatalog(Object.values(agentManifests).map((manifest) => manifest.id))],
    ready: { snapshot: true, transcript: true, themeCatalogReceived: true, slashCatalogReceived: true },
    submit: "ok",
    reply: expect.stringMatching(/^Reply /),
    resyncedReply: seen.reply,
    resync: "ok",
    document: "object",
    pick: { pickId: 1, directory: false, multiple: true },
    picked: [picked],
  });
  expect(JSON.parse(frame!)).toEqual({ x: 10, y: 20, width: 1200, height: 800, maximized: true });
}, 60_000);

test("a crashed interface starts again on the same host", async () => {
  const { seen } = await nativeWindow({ NATIVE_UI_CRASH: "1" });
  expect(seen.picked).toHaveLength(1);
  expect(seen.ready).toEqual({ snapshot: true, transcript: true, themeCatalogReceived: true, slashCatalogReceived: true });
}, 60_000);

test.skipIf(process.platform === "win32")("the bundled host finds the interface and receives a second launch from another process", async () => {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  const bundle = join(harness.directory, "CodeBun bundle ação");
  const runtime = join(bundle, "bin", "bun");
  const scripts = join(bundle, "Resources", "app", "bun");
  const native = join(bundle, "Resources", "app", "native");
  const assets = join(native, "assets");
  const report = join(harness.directory, "launches.jsonl");
  const interfaceScript = join(native, "interface.ts");
  const interfaceExecutable = join(native, "codebun-ui");
  await mkdir(join(bundle, "bin"), { recursive: true });
  await mkdir(assets, { recursive: true });
  await copyFile(process.execPath, runtime);
  await chmod(runtime, 0o755);
  await bundleHost(scripts);
  await writeFile(interfaceExecutable, '#!/bin/sh\nexec "$CODEBUN_TEST_BUN" "$CODEBUN_TEST_INTERFACE"\n', { mode: 0o755 });
  writeFileSync(interfaceScript, `
    import { appendFileSync } from "node:fs";
    const launch = { hostPid: process.ppid, assets: process.env.CODEBUN_UI_ASSETS };
    process.stdout.write(JSON.stringify({ id: 1, command: "ready" }) + "\\n");
    for await (const line of console) {
      const message = JSON.parse(line);
      if (message.id !== 1) continue;
      const { featureManifests, features } = message.result.snapshot;
      launch.hasAutopilot = featureManifests.some(({ id }) => id === "autopilot");
      launch.autopilotEnabled = features.autopilot;
      appendFileSync(process.env.CODEBUN_TEST_REPORT, JSON.stringify(launch) + "\\n");
    }
  `);
  const env = {
    ...process.env,
    CODEBUN_UI_BIN: undefined,
    CODEBUN_UI_ASSETS: undefined,
    CODEBUN_WELCOME: undefined,
    CODEBUN_STATE_DIR: join(harness.directory, "state"),
    CODEBUN_NO_UPDATE: "1",
    CODEBUN_TEST_BUN: runtime,
    CODEBUN_TEST_INTERFACE: interfaceScript,
    CODEBUN_TEST_REPORT: report,
  };
  const launch = () => Bun.spawn([runtime, join(scripts, "native.js"), harness.repo], {
    cwd: harness.repo, env, stdout: "ignore", stderr: "inherit",
  });
  const readLaunches = () => existsSync(report)
    ? readFileSync(report, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const owner = launch();
  cleanup.push(async () => { owner.kill(); await owner.exited; });
  await until(() => readLaunches().length === 1);
  const forwarded = launch();
  cleanup.push(async () => { forwarded.kill(); await forwarded.exited; });
  expect(await forwarded.exited).toBe(0);
  await until(() => readLaunches().length === 2);
  expect(readLaunches()).toEqual(Array(2).fill({
    hostPid: owner.pid,
    assets,
    hasAutopilot: true,
    autopilotEnabled: false,
  }));
  owner.kill();
  expect(await owner.exited).toBe(0);
}, 60_000);

test.skipIf(process.platform === "win32")("an interface that stopped reading is not reported as a write failure", async () => {
  const errors = spyOn(console, "error");
  cleanup.push(async () => errors.mockRestore());
  await nativeWindow({}, ["sh", "-c", `exec 0<&-; sleep 0.3; echo '{"id":1,"command":"ready"}'; sleep 1`]);
  expect(errors.mock.calls.flat().filter((line) => String(line).includes("write to interface"))).toEqual([]);
}, 60_000);

test.skipIf(process.platform === "win32")("an interface that never starts is announced once and exits non-zero", async () => {
  for (const command of [["sh", "-c", "exit 127"], ["/nonexistent/codebun-ui"]]) {
    const harness = await fixture();
    cleanup.push(harness.cleanup);
    const exit = Promise.withResolvers<number>();
    let notices = 0;
    const app = startNative({
      exit: exit.resolve,
      notify: () => { notices++; },
      ports: { updates: undefined },
      ui: {
        command,
        host: {
          native: fakeAdapters(),
          statePath: join(harness.directory, "state/db"),
          plugins: [],
          rtk: { executable: null, home: join(harness.directory, "home") },
          browser: { executable: null, home: join(harness.directory, "home") },
          codegraph: { executable: null, home: join(harness.directory, "home") },
          notifications: undefined,
        },
      },
    });
    await app.open({ welcome: false, workspace: harness.repo });
    expect(await exit.promise).toBe(1);
    expect(notices).toBe(1);
  }
}, 60_000);
