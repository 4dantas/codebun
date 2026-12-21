import { createCoordinator, type LocalCoordinator } from "../src/composition/local-coordinator";
import { test, expect, afterEach } from "bun:test";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { connectionManifest } from "../src/adapters/engines/manifest";
import { AgentConnections } from "../src/application/agent-connections";
import type { AgentUsage } from "../src/domain/types";
import { t } from "../src/i18n/core";

afterEach(() => {
  delete process.env.CODEBUN_MAX_AGENTS;
  delete process.env.CODEBUN_MAX_DEPTH;
});

async function gated() {
  const sandbox = await fixture();
  const path = join(sandbox.directory, "state/db");
  const store = new Store(path);
  const native = fakeAdapters();
  const plugins = new AgentConnections(store, native, connectionManifest);
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    plugins.adapters,
  );
  core.engineEnabled = plugins.connected;
  const userRows = () =>
    core
      .messages()
      .filter((m) => m.role === "user")
      .map((m) => m.text);
  return { f: sandbox, path, store, native, plugins, core, userRows };
}

test("a plugin runs only after the user connects it, and delegation leaves the others out", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const native = fakeAdapters();
  const plugins = new AgentConnections(store, native, connectionManifest);
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    plugins.adapters,
  );
  core.engineEnabled = plugins.connected;
  try {
    expect((await plugins.adapters.codex.probe()).available).toBe(false);
    expect(await core.send("hello")).toBe(false);
    expect(native.codex.sessions).toHaveLength(0);
    expect(core.orchestration()).not.toContain("codex:");

    plugins.setConnected("codex", true);
    expect((await plugins.status()).map((p) => p.connected)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(await core.send("hello")).toBe(true);
    expect(native.codex.sessions).toHaveLength(1);
    expect(core.orchestration()).toContain("codex:");
    expect(core.orchestration()).not.toContain("claude:");
    await expect(
      core.spawn(core.main.id, { engine: "claude", prompt: "x" }),
    ).rejects.toThrow(/Extensões/);
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("the agent limit changes at runtime, starts queued work and survives a restart", async () => {
  const sandbox = await fixture();
  const path = join(sandbox.directory, "state/db");
  const adapters = fakeAdapters();
  const workspace = await loadWorkspace(sandbox.repo);
  const core = createCoordinator(new Store(path), workspace, adapters);
  let restored: LocalCoordinator | undefined;
  try {
    expect(core.maxActors).toBe(4);
    core.setLimits({ maxActors: 2 });
    adapters.codex.hold = true;
    await core.spawn(core.main.id, { prompt: "one" });
    await core.spawn(core.main.id, { prompt: "two" });
    await until(() => core.tasks.some((t) => t.state === "running"));
    expect(core.tasks.filter((t) => t.state === "queued")).toHaveLength(1);
    core.setLimits({ maxActors: 3 });
    await until(() => core.tasks.every((t) => t.state === "running"));
    expect(() => core.setLimits({ maxActors: 0 })).toThrow(/Limites/);
    expect(() => core.setLimits({ maxDepth: 9 })).toThrow(/Limites/);
    expect(core.maxActors).toBe(3);
    await core.shutdown();
    restored = createCoordinator(new Store(path), workspace, fakeAdapters());
    expect(restored.maxActors).toBe(3);
    expect(restored.maxDepth).toBe(2);
  } finally {
    await (restored ?? core).shutdown();
    await sandbox.cleanup();
  }
});

test("the gate asks again on every turn and usage read of a session that is already open", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const native = fakeAdapters();
  const plugins = new AgentConnections(store, native, connectionManifest);
  const usage = { engine: "codex" } as AgentUsage;
  let closed = 0;
  const open = native.codex.open.bind(native.codex);
  native.codex.open = async (options, sink) => {
    const session = await open(options, sink);
    session.readUsage = async () => usage;
    const close = session.close.bind(session);
    session.close = async () => {
      closed++;
      await close();
    };
    return session;
  };
  const options = { actorId: "a", cwd: sandbox.repo } as Parameters<
    typeof native.codex.open
  >[0];
  const sink = { emit: () => {}, ask: async () => ({ allow: false }) };
  try {
    plugins.setConnected("codex", true);
    const session = await plugins.adapters.codex.open(options, sink);
    expect((await session.turn("one")).status).toBe("completed");
    expect(await session.readUsage!()).toBe(usage);

    plugins.setConnected("codex", false);
    await expect(session.turn("two")).rejects.toThrow(/Extensões/);
    await expect(session.readUsage!()).rejects.toThrow(/Extensões/);
    expect(native.codex.sessions[0]!.prompts).toEqual(["one"]);

    plugins.setConnected("codex", true);
    expect((await session.turn("three")).status).toBe("completed");

    const slow = native.codex.open.bind(native.codex);
    native.codex.open = async (options, sink) => {
      await Bun.sleep(40);
      return slow(options, sink);
    };
    const opening = plugins.adapters.codex.open(options, sink);
    opening.catch(() => {});
    await Bun.sleep(10);
    plugins.setConnected("codex", false);
    await expect(opening).rejects.toThrow(/Extensões/);
    expect(native.codex.sessions).toHaveLength(2);
    expect(closed).toBe(1);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("disconnecting the principal's plugin refuses the next message, drops the session and reconnecting works", async () => {
  const { f: harness, native, plugins, core, userRows } = await gated();
  try {
    plugins.setConnected("codex", true);
    expect(await core.submitMessage("first")).toBe(true);
    expect(core.main.session).toBeDefined();

    plugins.setConnected("codex", false);
    expect(await core.submitMessage("second")).toBe(false);
    expect(native.codex.sessions[0]!.prompts).toHaveLength(1);
    expect(core.main.session).toBeUndefined();
    expect(core.main.state).toBe("idle");
    expect(core.main.busy).toBeUndefined();
    expect(core.notice).toContain("Codex");
    expect(userRows()).toEqual(["first"]);
    expect(core.queuedMessages).toHaveLength(0);

    const reports = await core.refreshUsage();
    expect(reports.find((r) => r.engine === "codex")!.summary).toContain(
      "Extensões",
    );

    plugins.setConnected("codex", true);
    expect(await core.submitMessage("third")).toBe(true);
    expect(native.codex.sessions).toHaveLength(2);
    expect(native.codex.sessions[1]!.prompts).toHaveLength(1);
    expect(native.codex.sessions[1]!.prompts[0]).toContain("third");
    expect(userRows()).toEqual(["first", "third"]);

    plugins.setConnected("codex", false);
    core.conversation.mode = "goal";
    core.conversation.goal = { objective: "x", status: "paused", turns: 1 };
    await core.resumeGoal();
    expect(core.goalStatus()!.status).toBe("paused");
    expect(native.codex.sessions[1]!.prompts).toHaveLength(1);
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("a session left open on a disconnected plugin gets no turn even when the coordinator is not told which plugins are connected", async () => {
  const { f: harness, native, plugins, core } = await gated();
  core.engineEnabled = undefined;
  try {
    plugins.setConnected("codex", true);
    expect(await core.send("first")).toBe(true);
    plugins.setConnected("codex", false);
    expect(await core.send("second")).toBe(false);
    expect(native.codex.sessions[0]!.prompts).toHaveLength(1);
    expect(core.main.session).toBeUndefined();
    expect(core.main.state).toBe("idle");
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("a failed fallback switch leaves the principal on the disconnected plugin without work, and a switch never lands on a plugin disconnected meanwhile", async () => {
  const { f: harness, native, plugins, core } = await gated();
  try {
    plugins.setConnected("codex", true);
    plugins.setConnected("claude", true);
    expect(await core.send("first")).toBe(true);

    native.claude.failOpen = true;
    plugins.setConnected("codex", false);
    await expect(core.switch("claude")).rejects.toThrow(/Cannot connect/);
    expect(core.main.engine).toBe("codex");
    expect(await core.send("second")).toBe(false);
    expect(native.codex.sessions[0]!.prompts).toHaveLength(1);
    expect(core.main.session).toBeUndefined();

    plugins.setConnected("codex", true);
    native.claude.failOpen = false;
    const open = native.claude.open.bind(native.claude);
    native.claude.open = async (options, sink) => {
      await Bun.sleep(60);
      return open(options, sink);
    };
    const switching = core.switch("claude");
    switching.catch(() => {});
    await until(() => core.notice === "Conectando ao novo agente");
    plugins.setConnected("claude", false);
    await expect(switching).rejects.toThrow(/Extensões/);
    expect(core.main.engine).toBe("codex");
    expect(core.conversation.engine).toBe("codex");
    expect(await core.send("third")).toBe(true);
    expect(native.claude.sessions.flatMap((session) => session.prompts)).toEqual([]);
    expect(native.codex.sessions.at(-1)!.prompts.at(-1)).toContain("third");
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("a delegation preference for a disconnected plugin counts as no preference", async () => {
  const { f: harness, plugins, core } = await gated();
  try {
    plugins.setConnected("codex", true);
    plugins.setConnected("claude", true);
    core.setDelegation("claude");
    expect(core.orchestration()).toContain("the user prefers claude");
    expect((await core.spawn(core.main.id, { prompt: "x" })).engine).toBe(
      "claude",
    );

    plugins.setConnected("claude", false);
    expect(core.orchestration()).not.toContain("claude");
    expect(core.orchestration()).toContain(
      "name engine explicitly on every spawn_agent",
    );
    expect((await core.spawn(core.main.id, { prompt: "y" })).engine).toBe(
      "codex",
    );
    expect(core.delegation).toBe("claude");
    await expect(
      core.spawn(core.main.id, { engine: "claude", prompt: "z" }),
    ).rejects.toThrow(/Extensões/);
    await until(() =>
      core.tasks.every((t) => ["completed", "failed"].includes(t.state)),
    );
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("what the user connected survives a restart; anything else in the preference reads as disconnected", async () => {
  const { f: harness, path, plugins, core } = await gated();
  try {
    plugins.setConnected("claude", true);
    core.store.setPreference("engine-connected:codex", "{broken");
    await core.shutdown();
    const store = new Store(path);
    const again = new AgentConnections(store, fakeAdapters(), connectionManifest);
    expect(
      (["codex", "claude", "antigravity", "cursor"] as const).map(again.connected),
    ).toEqual([false, true, false, false]);
    expect((await again.adapters.codex.probe()).available).toBe(false);
    expect((await again.adapters.claude.probe()).available).toBe(true);
    store.close();
  } finally {
    await harness.cleanup();
  }
});

test("a saved or exported limit that is not valid is skipped instead of stopping startup", async () => {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "state/db");
  const limits = async (saved?: string, ...args: [number?, number?]) => {
    const store = new Store(path);
    store.setPreference("delegation-limits", saved ?? "");
    const core = createCoordinator(
      store,
      workspace,
      fakeAdapters(),
      undefined,
      ...args,
    );
    const { maxActors, maxDepth } = core;
    await core.shutdown();
    return [maxActors, maxDepth];
  };
  try {
    for (const saved of [
      "null",
      "[1]",
      "garbage",
      '"3"',
      '{"maxActors":64}',
      '{"maxActors":"3"}',
      '{"maxActors":2.5,"maxDepth":-1}',
    ])
      expect(await limits(saved), saved).toEqual([4, 2]);
    expect(await limits('{"maxActors":99,"maxDepth":5}')).toEqual([4, 5]);

    for (const value of ["abc", "0", "40", "3.5", ""]) {
      process.env.CODEBUN_MAX_AGENTS = process.env.CODEBUN_MAX_DEPTH = value;
      expect(await limits(), JSON.stringify(value)).toEqual([
        4,
        value === "0" ? 0 : 2,
      ]);
    }

    process.env.CODEBUN_MAX_AGENTS = "6";
    process.env.CODEBUN_MAX_DEPTH = "3";
    expect(await limits()).toEqual([6, 3]);
    expect(await limits('{"maxActors":8}')).toEqual([8, 3]);
    expect(await limits('{"maxActors":8,"maxDepth":1}', 2)).toEqual([2, 1]);
    expect(await limits('{"maxActors":8}', 99, 0)).toEqual([8, 0]);
  } finally {
    await sandbox.cleanup();
  }
});

test("stepping one limit saves only that one; the other keeps following the environment", async () => {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "state/db");
  try {
    process.env.CODEBUN_MAX_DEPTH = "3";
    const core = createCoordinator(new Store(path), workspace, fakeAdapters());
    core.setLimits({ maxActors: 5 });
    expect([core.maxActors, core.maxDepth]).toEqual([5, 3]);
    await core.shutdown();

    process.env.CODEBUN_MAX_DEPTH = "1";
    const again = createCoordinator(new Store(path), workspace, fakeAdapters());
    expect([again.maxActors, again.maxDepth]).toEqual([5, 1]);
    again.setLimits({ maxDepth: 4 });
    expect(JSON.parse(again.store.preference("delegation-limits")!)).toEqual({
      maxActors: 5,
      maxDepth: 4,
    });
    await again.shutdown();
  } finally {
    await sandbox.cleanup();
  }
});

test("lowering the limit below the running count lets them finish and holds the queue until a slot frees", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const count = (state: string) =>
    core.tasks.filter((t) => t.state === state).length;
  const finish = (index: number) =>
    adapters.codex.sessions[index]!.wait!.resolve({
      text: "done",
      status: "completed",
    });
  try {
    adapters.codex.hold = true;
    for (const prompt of ["a", "b", "c", "d"])
      await core.spawn(core.main.id, { prompt });
    await until(() => count("running") === 3);
    core.setLimits({ maxActors: 2 });
    expect(count("running")).toBe(3);
    expect(count("queued")).toBe(1);
    for (const index of [0, 1]) {
      finish(index);
      await until(() => count("completed") === index + 1);
      await Bun.sleep(30);
      expect(count("queued")).toBe(1);
    }
    finish(2);
    await until(() => count("running") === 1 && count("queued") === 0);
    expect(adapters.codex.maxActive).toBe(3);
  } finally {
    adapters.codex.hold = false;
    for (const session of adapters.codex.sessions)
      session.wait?.resolve({ text: "", status: "completed" });
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("a queued task the lowered limits no longer allow is cancelled and the principal is told", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const state = (id: string) => core.tasks.find((t) => t.id === id)!.state;
  try {
    core.setLimits({ maxActors: 2 });
    adapters.codex.hold = true;
    const parent = await core.spawn(core.main.id, { prompt: "parent" });
    await until(() => state(parent.id) === "running");
    const sibling = await core.spawn(core.main.id, { prompt: "sibling" });
    const child = await core.spawn(parent.id, { prompt: "child" });
    expect([state(sibling.id), state(child.id)]).toEqual(["queued", "queued"]);

    core.setLimits({ maxDepth: 1 });
    await until(() => state(child.id) === "cancelled");
    expect(state(sibling.id)).toBe("queued");
    expect(core.main.inbox.join("\n")).toContain(
      `[${child.name}] (id=${child.id}; engine=codex)\n"${t("state.cancelled")}`,
    );

    core.setLimits({ maxActors: 1 });
    await until(() => state(sibling.id) === "cancelled");
    expect(core.main.inbox.join("\n")).toContain(
      `[${sibling.name}] (id=${sibling.id}; engine=codex)\n"${t("state.cancelled")}`,
    );
    expect((await core.waitTask(core.main.id, sibling.id, 300)).state).toBe(
      "cancelled",
    );
    expect(state(parent.id)).toBe("running");

    adapters.codex.sessions[0]!.wait!.resolve({
      text: "done",
      status: "completed",
    });
    await until(() => state(parent.id) === "completed");
    core.conversation.mode = "goal";
    core.conversation.goal = { objective: "x", status: "active", turns: 1 };
    expect(core.updateGoal(core.main.id, "complete", "all done").status).toBe(
      "complete",
    );
  } finally {
    adapters.codex.hold = false;
    await core.shutdown();
    await sandbox.cleanup();
  }
});
