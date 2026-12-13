import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deferred } from "../../src/adapters/engines/rpc";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host } from "../src/host/host";
import { Codegraph } from "../../src/adapters/codegraph";
import type { CodegraphStatus } from "../../src/domain/managed-tools";
import { Lightpanda } from "../../src/adapters/browser/lightpanda";
import { Rtk } from "../../src/adapters/rtk";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

async function setup(welcome = false) {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  const second = join(harness.directory, "other");
  await mkdir(second);
  const workspace = join(harness.directory, "multi.code-workspace");
  await writeFile(
    workspace,
    JSON.stringify({ folders: [{ path: harness.repo }, { path: second }] }),
  );
  const native = fakeAdapters();
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: welcome ? undefined : workspace,
    welcome,
    native,
    statePath: join(harness.directory, "state/db"),
    plugins: [],
    rtk: { executable: null, home: join(harness.directory, "home") },
    browser: { executable: null, home: join(harness.directory, "home") },
    codegraph: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    zoom() {},
    emit() {},
  });
  await host.start();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= host.shutdown());
  cleanup.push(close);
  return { f: harness, second, workspace, host, native, close };
}

function getCodegraph(host: Host) {
  return host.core.infrastructure.sessionTools.find((tool) => tool instanceof Codegraph)!;
}

test("agent extensions share installation and preferences across conversation switches", async () => {
  const { host, second } = await setup();
  const [rtk, browser, graph] = host.core.infrastructure.sessionTools;
  expect(rtk).toBeInstanceOf(Rtk);
  expect(browser).toBeInstanceOf(Lightpanda);
  expect(graph).toBeInstanceOf(Codegraph);
  const status = await host.handlers.codegraphStatus(undefined);
  expect(status.state).toBe("absent");
  expect(status.project).toBeUndefined();
  await host.handlers.setCodegraph({ enabled: true });
  await host.handlers.setBrowser({ enabled: true });
  await host.handlers.setRtk({ enabled: false });
  await host.handlers.workspaceOpen({ path: second });
  const [nextRtk, nextBrowser, nextGraph] = host.core.infrastructure.sessionTools;
  expect(nextRtk).toBe(rtk);
  expect(nextBrowser).toBe(browser);
  expect(nextGraph).toBe(graph);
  expect((await host.handlers.rtkStatus(undefined)).enabled).toBe(false);
  expect((await host.handlers.codegraphStatus(undefined)).enabled).toBe(true);
  expect((await host.handlers.browserStatus(undefined)).enabled).toBe(true);
  await host.handlers.setCodegraph({ enabled: false });
  expect((await host.handlers.codegraphStatus(undefined)).enabled).toBe(false);
  expect((await host.handlers.browserStatus(undefined)).enabled).toBe(true);
});

test("index requests use the chosen available root even when the active root changes", async () => {
  const { host, f: testHost, second } = await setup();
  const graph = getCodegraph(host);
  const [one, two] = host.core.conversation.workspace.folders;
  const gate = deferred<CodegraphStatus>();
  const initialize = spyOn(
    graph,
    "initialize",
  ).mockImplementation(() => gate.promise);
  const cancel = spyOn(
    graph,
    "cancelInitialize",
  ).mockImplementation(() => {});
  try {
    const run = host.handlers.codegraphInitialize({ rootId: one!.id });
    expect(initialize.mock.calls[0]).toEqual([testHost.repo]);
    await host.handlers.rootSelect({ id: two!.id });
    const status = await host.handlers.codegraphStatus({ rootId: two!.id });
    expect(status.project?.root).toBe(second);
    await host.handlers.codegraphCancelInitialize({ rootId: one!.id });
    expect(cancel.mock.calls[0]).toEqual([testHost.repo]);
    gate.resolve({
      state: "ready",
      enabled: false,
      project: { root: testHost.repo, state: "ready" },
    });
    expect((await run).project?.root).toBe(testHost.repo);
    expect(() =>
      host.handlers.codegraphInitialize({ rootId: testHost.directory }),
    ).toThrow();
    expect(() =>
      host.handlers.codegraphInitialize({ rootId: "missing" }),
    ).toThrow();
    expect(initialize).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve({ state: "absent", enabled: false });
    initialize.mockRestore();
    cancel.mockRestore();
  }
});

test("the welcome placeholder cannot be indexed", async () => {
  const { host } = await setup(true);
  expect(
    (await host.handlers.codegraphStatus(undefined)).project,
  ).toBeUndefined();
  expect(() =>
    host.handlers.codegraphInitialize({
      rootId: host.core.conversation.workspace.activeRootId,
    }),
  ).toThrow();
});

test("shutdown awaits extension cleanup while the preference store is still open", async () => {
  const { host, close } = await setup();
  const gate = deferred<void>();
  let entered = false;
  const stop = spyOn(getCodegraph(host), "shutdown").mockImplementation(
    async () => {
      entered = true;
      await gate.promise;
      host.core.store.setPreference("codegraph-cleanup", "done");
    },
  );
  const shutdown = close();
  let finished = false;
  void shutdown.then(() => {
    finished = true;
  });
  try {
    await until(() => entered);
    expect(finished).toBe(false);
    gate.resolve();
    await shutdown;
    expect(finished).toBe(true);
  } finally {
    gate.resolve();
    stop.mockRestore();
  }
});
