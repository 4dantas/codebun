import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host, type HostOptions } from "../src/host/host";
import { hostFeatures } from "../src/features/registry.host";
import hello from "../src/features/hello/manifest";
import {
  commandFor,
  parseResults,
  type TestState,
} from "../src/features/tests/shared";

async function setup() {
  process.env.LC_ALL = "pt_BR.UTF-8";
  const harness = await fixture();
  const native = fakeAdapters();
  const made: string[] = [];
  const options: HostOptions = {
    version: "test",
    invocation: { command: "true", args: [] },
    emit: () => {},
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: () => {},
    statePath: join(harness.directory, "state/db"),
    native,
    workspace: harness.repo,
    rtk: { executable: null, home: join(harness.directory, "home") },
    voice: {
      voiceSupported: () => false,
      voiceInstalled: () => false,
      voiceDownloadSize: () => 0,
      otherRecognition: () => false,
    },
    plugins: hostFeatures.map((plugin) => ({
      ...plugin,
      service: async () => {
        made.push(plugin.manifest.id);
        return plugin.service!();
      },
    })),
  };
  let host = new Host(options);
  await host.start();
  const call = <T>(id: string, name: string, input?: unknown) =>
    host.handlers.plugin({ id, name, input }) as Promise<T>;
  return {
    f: harness,
    get host() {
      return host;
    },
    native,
    made,
    options,
    call,
    finished: (id: string) =>
      until(() => {
        const current =
          host.core.conversation.id === id
            ? host.core
            : (host as any).parked.get(id)?.core;
        return (
          !current?.main.busy &&
          ["settled", "settled-error"].includes(
            host.core.store.operation(`principal:${id}`)?.status,
          )
        );
      }),
    restart: async () => {
      await host.shutdown();
      host = new Host(options);
      await host.start();
    },
    done: async () => {
      await host.shutdown();
      await harness.cleanup();
    },
  };
}

test("the host registry preserves native feature view order", async () => {
  const setupFixture = await setup();
  try {
    const manifests = setupFixture.host.snapshot().featureManifests ?? [];
    expect(manifests.map(({ id }) => id)).toEqual([
      "dashboard",
      "git",
      "lsp",
      "computer-control",
      "autopilot",
      "excalidraw",
    ]);
    const nativeViewIds = [...manifests, hello]
      .filter(({ view }) => view !== undefined)
      .sort(
        (first, second) =>
          (first.view?.order ?? Infinity) - (second.view?.order ?? Infinity),
      )
      .map(({ id }) => id);
    expect(nativeViewIds).toEqual(["git", "hello", "dashboard"]);
  } finally {
    await setupFixture.done();
  }
});

test("computer control stays in the catalog and remembers explicit activation across restarts", async () => {
  const setupFixture = await setup();
  const id = "computer-control";
  try {
    const settings = () => setupFixture.call(id, "settings");
    const extension = setupFixture.host.snapshot().featureManifests?.find((manifest) => manifest.id === id);
    expect(extension?.name.pt).toBe("Copiloto");
    expect(extension?.description?.pt).toContain("@Copiloto");
    expect(setupFixture.host.snapshot().features?.[id]).toBe(false);
    await expect(settings()).rejects.toThrow();
    expect(setupFixture.made).toEqual([]);
    await setupFixture.host.handlers.extensionInstall({ id: "feature:computer-control" });
    await setupFixture.restart();
    expect(setupFixture.host.snapshot().features?.[id]).toBe(true);
    expect(await settings()).toMatchObject({ mode: "ask" });
    await setupFixture.host.handlers.extensionUninstall({ id: "feature:computer-control" });
    await setupFixture.restart();
    expect(setupFixture.host.snapshot().features?.[id]).toBe(false);
    await expect(settings()).rejects.toThrow();
  } finally {
    await setupFixture.done();
  }
});

test("the permanent permission of Copiloto survives a restart until the person goes back to asking", async () => {
  const desktop = await setup();
  const feature = "computer-control";
  try {
    await desktop.host.handlers.extensionInstall({ id: "feature:computer-control" });
    await desktop.call(feature, "setMode", { mode: "auto" });
    await desktop.restart();
    expect(await desktop.call(feature, "settings")).toMatchObject({ mode: "auto" });
    expect(await desktop.call(feature, "setMode", { mode: "ask" })).toMatchObject({ mode: "ask" });
    await desktop.restart();
    expect(await desktop.call(feature, "settings")).toMatchObject({ mode: "ask" });
    expect(desktop.host.snapshot().features?.[feature]).toBe(true);
  } finally {
    await desktop.done();
  }
});

test("feature services stay lazy and removed notes reject requests", async () => {
  const setupFixture = await setup();
  try {
    expect(setupFixture.made).toEqual([]);
    expect(hostFeatures.some((plugin) => plugin.manifest.id === "notes")).toBe(
      false,
    );
    await expect(setupFixture.call("notes", "list")).rejects.toThrow();
    expect(setupFixture.made).toEqual([]);
    await setupFixture.call("dashboard", "load");
    expect(setupFixture.made).toEqual(["dashboard"]);
  } finally {
    await setupFixture.done();
  }
});

test("test plugin detects a package script, executes it, parses failures and refuses escaping files", async () => {
  const setupFixture = await setup();
  try {
    await writeFile(
      join(setupFixture.f.repo, "package.json"),
      JSON.stringify({
        packageManager: "bun@1.4.3",
        scripts: { test: "bun fake-tests.js" },
      }),
    );
    await writeFile(
      join(setupFixture.f.repo, "fake-tests.js"),
      "console.log('tests/cart.test.ts:'); console.log('(pass) totals'); console.error('(fail) validation'); process.exit(1);",
    );
    const before = await setupFixture.call<TestState>("tests", "state");
    expect(before.detected?.command).toEqual(["bun", "run", "test"]);
    const after = await setupFixture.call<TestState>("tests", "run", {
      mode: "all",
    });
    expect(after.running).toBe(false);
    expect(after.result?.code).toBe(1);
    expect(after.result?.cases).toContainEqual({
      name: "validation",
      file: "tests/cart.test.ts",
      status: "failed",
    });
    await expect(
      setupFixture.call("tests", "run", {
        mode: "file",
        file: "../escape.test.ts",
      }),
    ).rejects.toThrow();
    expect(
      commandFor(before.detected!, "failed", undefined, {
        files: ["tests/cart.test.ts", "tests/cart.test.ts"],
      }),
    ).toEqual(["bun", "run", "test", "tests/cart.test.ts"]);
  } finally {
    await setupFixture.done();
  }
});

test("test commands cover native runners and parse their common failure formats", () => {
  expect(
    commandFor(
      { runner: "cargo", command: ["cargo", "test"] },
      "file",
      "tests/cart.rs",
    ),
  ).toEqual(["cargo", "test", "--test", "cart"]);
  expect(
    commandFor(
      { runner: "go", command: ["go", "test"] },
      "file",
      "cart/cart_test.go",
    ),
  ).toEqual(["go", "test", "./cart"]);
  expect(
    commandFor(
      { runner: "jest", command: ["npm", "run", "test"], separator: true },
      "file",
      "cart.test.ts",
    ),
  ).toEqual(["npm", "run", "test", "--", "--watch=false", "cart.test.ts"]);
  expect(
    parseResults(
      "FAILED tests/test_cart.py::test_total - AssertionError\ntest cart::total ... FAILED\n--- FAIL: TestTotal (0.01s)\nFAIL src/cart.test.ts",
    ).filter((test) => test.status === "failed"),
  ).toHaveLength(4);
});

test("native runners repeat failed names instead of treating them as filenames", () => {
  expect(
    commandFor(
      { runner: "cargo", command: ["cargo", "test"] },
      "failed",
      undefined,
      { names: ["cart::total"] },
    ),
  ).toEqual(["cargo", "test", "--", "--exact", "cart::total"]);
  expect(
    commandFor(
      { runner: "go", command: ["go", "test"] },
      "failed",
      undefined,
      { names: ["TestTotal (0.01s)"] },
    ),
  ).toEqual(["go", "test", "./...", "-run", "^(TestTotal)$"]);
});

test("chat checkpoints map to the request, restore user files and undo without changing transcript", async () => {
  const setupFixture = await setup();
  try {
    await setupFixture.host.handlers.pluginConnect({ id: "codex" });
    await setupFixture.host.core.send("Checkpoint request");
    const extensionTask = setupFixture.host.core.store
      .transcript(setupFixture.host.core.conversation.id)
      .find((row) => row.role === "user")!;
    const checkpoints = await setupFixture.host.handlers.checkpointList({
      messageId: extensionTask.id,
    });
    expect(checkpoints).toHaveLength(1);
    const original = await Bun.file(
      join(setupFixture.f.repo, "main.txt"),
    ).text();
    await writeFile(
      join(setupFixture.f.repo, "main.txt"),
      "edited after request",
    );
    const restored = await setupFixture.host.handlers.checkpointRestore({
      ref: checkpoints[0]!.ref,
      rootId: checkpoints[0]!.rootId,
    });
    expect(restored.status).toBe("applied");
    expect(await Bun.file(join(setupFixture.f.repo, "main.txt")).text()).toBe(
      original,
    );
    await setupFixture.host.handlers.checkpointRestore({
      ref: restored.backup.ref,
      rootId: checkpoints[0]!.rootId,
    });
    expect(await Bun.file(join(setupFixture.f.repo, "main.txt")).text()).toBe(
      "edited after request",
    );
    expect(
      setupFixture.host.core.store
        .transcript(setupFixture.host.core.conversation.id)
        .some((message) => message.id === extensionTask.id),
    ).toBe(true);
  } finally {
    await setupFixture.done();
  }
});
