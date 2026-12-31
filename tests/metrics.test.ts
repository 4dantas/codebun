import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maintainDatabase } from "../src/adapters/storage/maintenance";
import { Store } from "../src/adapters/storage/store";
import { normalizeUsage } from "../src/domain/usage";
import { restoreUsage } from "../src/application/actor-events";
import { usageBaseline } from "../src/adapters/storage/usage";
import {
  aggregateMetrics,
  aggregateRtkSavings,
  readMetrics,
} from "../src/adapters/metrics";
import { loadWorkspace } from "../src/adapters/workspace/load";
import type {
  Conversation,
  EventKind,
  Task,
  UsageRecord,
} from "../src/domain/types";
import { fakeAdapters, fixture, until } from "./helpers";
import { sumUsage } from "../desktop/src/remote-page/screens/usage/format";

const meta = {
  engine: "claude" as const,
  projectId: "project",
  nativeId: "native",
  model: "sonnet",
  effort: "high",
};
const conversation: Conversation = {
  id: "conversation",
  engine: "claude",
  mode: "auto",
  model: "sonnet",
  effort: "high",
  generation: 0,
  title: "Synthetic metrics fixture",
  createdAt: "2026-11-01T00:00:00Z",
  workspace: {
    id: "workspace",
    name: "Project",
    activeRootId: "project",
    folders: [
      { id: "project", name: "Project", path: "/synthetic", available: true },
    ],
  },
};
async function database() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-metrics-"));
  const path = join(directory, "db");
  const store = new Store(path);
  store.saveConversation(conversation);
  const event = (
    actor: string,
    kind: EventKind,
    data: unknown,
    at = "2026-11-10T12:00:00Z",
  ) =>
    store.db
      .query(
        "INSERT INTO events(conversation_id,actor_id,kind,payload_json,recorded_at) VALUES(?,?,?,?,?)",
      )
      .run(conversation.id, actor, kind, JSON.stringify(data), at);
  return {
    path,
    store,
    event,
    done: async () => {
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("usage normalization preserves cache subsets, native model deltas, missing cost and counter resets", () => {
  const first = normalizeUsage(
    {
      inputTokens: 110,
      outputTokens: 20,
      cacheReadTokens: 80,
      cacheCreationTokens: 10,
      costUsd: 1,
      cumulative: true,
      models: {
        sonnet: { inputTokens: 100, outputTokens: 15, costUsd: 0.9 },
        haiku: { inputTokens: 10, outputTokens: 5, costUsd: 0.1 },
      },
    },
    undefined,
    meta,
  );
  const next = normalizeUsage(
    {
      inputTokens: 130,
      outputTokens: 30,
      cacheReadTokens: 90,
      cacheCreationTokens: 10,
      costUsd: 1.2,
      cumulative: true,
      models: {
        sonnet: { inputTokens: 115, outputTokens: 22, costUsd: 1.05 },
        haiku: { inputTokens: 15, outputTokens: 8, costUsd: 0.15 },
      },
    },
    first,
    meta,
  );
  expect(next.delta).toMatchObject({
    inputTokens: 20,
    outputTokens: 10,
    cacheReadTokens: 10,
    cacheCreationTokens: 0,
  });
  expect(next.delta.costUsd).toBeCloseTo(0.2);
  expect(next.models?.sonnet?.inputTokens).toBe(15);
  expect(next.models?.haiku?.inputTokens).toBe(5);
  expect(next.sessionTotal.inputTokens).toBe(130);
  expect(next.source).toBe("cumulative");
  const replay = normalizeUsage(
    { ...next.sessionTotal, cumulative: true },
    next,
    meta,
  );
  expect(replay.delta.inputTokens).toBe(0);
  expect(replay.delta.costUsd).toBe(0);
  const measured = normalizeUsage(
    { inputTokens: 4, outputTokens: 3, source: "measured" },
    next,
    meta,
  );
  expect(measured.sessionTotal.inputTokens).toBe(134);
  expect(measured.delta.costUsd).toBeUndefined();
  const reset = normalizeUsage(
    { inputTokens: 5, cumulative: true },
    measured,
    meta,
  );
  expect(reset.delta.inputTokens).toBe(5);
  expect(reset.approximate).toBe(true);
  const context = normalizeUsage(
    { contextTokens: 12000, source: "estimated" },
    undefined,
    { ...meta, engine: "antigravity" },
  );
  expect(context.delta).toEqual({});
  expect(context.contextTokens).toBe(12000);
  const interrupted = normalizeUsage(
    { inputTokens: 2, source: "estimated" },
    first,
    meta,
  );
  const resumed = normalizeUsage(
    {
      inputTokens: 115,
      cumulative: true,
      models: { sonnet: { inputTokens: 105 }, haiku: { inputTokens: 10 } },
    },
    interrupted,
    meta,
  );
  expect(resumed.delta.inputTokens).toBe(3);
  expect(resumed.models).toBeUndefined();
  expect(resumed.modelTotals?.sonnet?.inputTokens).toBe(105);
});

test("occupancy survives reports without it and never counts as consumption", () => {
  const occupied = normalizeUsage({ contextTokens: 500 }, undefined, meta);
  expect(occupied.delta).toEqual({});
  const spent = normalizeUsage(
    { inputTokens: 100, cumulative: true, contextWindow: 200000, models: { sonnet: { inputTokens: 100 } } },
    occupied,
    meta,
  );
  expect(spent).toMatchObject({ contextTokens: 500, contextWindow: 200000, approximate: false });
  expect(spent.models?.sonnet?.inputTokens).toBe(100);
  const next = normalizeUsage({ contextTokens: 800 }, spent, meta);
  expect(next.delta).toEqual({});
  expect(next.sessionTotal).toEqual(spent.sessionTotal);
  expect(next.modelTotals).toEqual(spent.modelTotals);
  expect(next).toMatchObject({ contextTokens: 800, contextWindow: 200000 });
  const switched = normalizeUsage({ contextTokens: 900 }, { ...next, model: "sonnet" }, { ...meta, model: "opus" });
  expect(switched.contextWindow).toBeUndefined();
});

test("legacy cumulative actors are deduplicated before day filtering and marked approximate", async () => {
  const metricsDb = await database();
  try {
    metricsDb.event(
      "principal:old",
      "session",
      {
        engine: "claude",
        id: "",
        capabilities: { selectedModel: "sonnet", effort: "high" },
      },
      "2026-11-09T10:00:00Z",
    );
    metricsDb.event(
      "principal:old",
      "usage",
      { inputTokens: 100, outputTokens: 30, costUsd: 1, cumulative: true },
      "2026-11-09T10:01:00Z",
    );
    metricsDb.event("principal:new", "session", {
      engine: "claude",
      id: "native",
      capabilities: { selectedModel: "sonnet", effort: "high" },
    });
    metricsDb.event("principal:new", "usage", {
      inputTokens: 120,
      outputTokens: 40,
      costUsd: 1.25,
      cumulative: true,
    });
    metricsDb.event("principal:new", "usage", {
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      cumulative: false,
    });
    metricsDb.event("principal:new", "usage", {
      inputTokens: 140,
      outputTokens: 45,
      costUsd: 1.5,
      cumulative: true,
    });
    const result = readMetrics(metricsDb.store.db, {
      since: "2026-11-10",
      until: "2026-11-11",
      projectId: "project",
    });
    expect(result.usage).toHaveLength(1);
    expect(result.usage[0]).toMatchObject({
      day: "2026-11-10",
      engine: "claude",
      model: "sonnet",
      effort: "high",
      inputTokens: 40,
      outputTokens: 15,
      costUsd: 0.5,
      approximate: true,
    });
    expect(
      readMetrics(metricsDb.store.db).usage.reduce(
        (sum, bucket) => sum + (bucket.inputTokens ?? 0),
        0,
      ),
    ).toBe(140);
    expect(result.models[0]?.sessions).toBe(1);
    expect(readMetrics(metricsDb.store.db, { projectId: "other" }).usage).toEqual([]);
    expect(
      usageBaseline(
        metricsDb.store.db,
        conversation.id,
        "principal:fresh",
        { engine: "claude", nativeId: "native", origin: "/synthetic" },
      )?.sessionTotal.inputTokens,
    ).toBe(140);
  } finally {
    await metricsDb.done();
  }
});

test("modern metric queries split native models, group execution outcomes and count tools once", async () => {
  const metricsDb = await database();
  try {
    const record = normalizeUsage(
      {
        inputTokens: 110,
        outputTokens: 20,
        costUsd: 1,
        cumulative: true,
        models: {
          sonnet: {
            inputTokens: 100,
            outputTokens: 15,
            cacheReadTokens: 80,
            costUsd: 0.9,
          },
          haiku: { inputTokens: 10, outputTokens: 5, costUsd: 0.1 },
        },
      },
      undefined,
      meta,
    );
    metricsDb.event("principal:a", "usage", record);
    metricsDb.event("principal:a", "tool", {
      type: "tool",
      id: "one",
      title: "Read",
      state: "running",
      kind: "read",
      engine: "claude",
      projectId: "project",
    });
    metricsDb.event("principal:a", "tool", {
      type: "tool",
      id: "one",
      title: "",
      state: "failed",
      engine: "claude",
      projectId: "project",
    });
    metricsDb.event("principal:a", "subagent", {
      version: 2,
      ...meta,
      actorId: "principal:a",
      id: "child",
      title: "Explore",
      state: "running",
      startedAt: 1000,
      updatedAt: 1000,
    });
    metricsDb.event("principal:a", "subagent", {
      version: 2,
      ...meta,
      actorId: "principal:a",
      id: "child",
      title: "Explore",
      state: "completed",
      startedAt: 1000,
      updatedAt: 3000,
      completedAt: 3000,
    });
    const task: Task = {
      id: "delegate",
      conversationId: conversation.id,
      parentId: "principal:a",
      engine: "codex",
      rootId: "project",
      prompt: "Synthetic",
      depth: 1,
      state: "completed",
      editing: true,
      generation: 0,
      createdAt: "2026-11-10T10:00:00Z",
      updatedAt: "2026-11-20T10:00:00Z",
      startedAt: "2026-11-10T10:00:05Z",
      completedAt: "2026-11-10T10:00:08Z",
    };
    metricsDb.store.saveTask(task);
    metricsDb.event("call:a", "call", {
      version: 2,
      ...meta,
      phase: "started",
      startedAt: "2026-11-10T10:00:00Z",
    });
    metricsDb.event("call:a", "call", {
      version: 2,
      ...meta,
      phase: "ended",
      startedAt: "2026-11-10T10:00:00Z",
      completedAt: "2026-11-10T10:00:07Z",
    });
    metricsDb.event("principal:a", "dictation", {
      version: 2,
      startedAt: "2026-11-10T10:00:00Z",
      completedAt: "2026-11-10T10:00:02Z",
      characters: 20,
      outcome: "completed",
    });
    metricsDb.event("principal:a", "permission", {
      version: 2,
      ...meta,
      id: "p",
      phase: "asked",
      isQuestion: false,
    });
    metricsDb.event("principal:a", "permission", {
      version: 2,
      ...meta,
      id: "p",
      phase: "answered",
      isQuestion: false,
      allow: false,
    });
    const before = metricsDb.store.db.query("SELECT COUNT(*) AS n FROM events").get();
    const result = readMetrics(metricsDb.store.db);
    expect(
      result.usage.map((bucket) => [bucket.model, bucket.inputTokens]),
    ).toEqual([
      ["sonnet", 100],
      ["haiku", 10],
    ]);
    expect(result.delegates[0]).toMatchObject({
      engine: "codex",
      outcome: "completed",
      editing: true,
      count: 1,
      timedCount: 1,
      durationMs: 3000,
      approximate: false,
    });
    expect(result.nativeAgents[0]).toMatchObject({
      outcome: "completed",
      count: 1,
      durationMs: 2000,
    });
    expect(result.tools).toEqual([
      {
        engine: "claude",
        projectId: "project",
        kind: "read",
        count: 1,
        failed: 1,
        approximate: false,
      },
    ]);
    expect(result.calls).toEqual({
      started: 1,
      ended: 1,
      durationMs: 7000,
      approximate: false,
    });
    expect(result.dictations).toMatchObject({
      count: 1,
      characters: 20,
      durationMs: 2000,
    });
    expect(result.permissions).toMatchObject({
      asked: 1,
      answered: 1,
      denied: 1,
    });
    expect(result.approximate).toBe(false);
    expect(metricsDb.store.db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual(
      before,
    );
    expect(
      aggregateMetrics({ conversations: [], tasks: [], events: [] }).usage,
    ).toEqual([]);
  } finally {
    await metricsDb.done();
  }
});

test("legacy ACP occupancy never becomes consumed tokens and old delegate timing is unknown", async () => {
  const metricsDb = await database();
  try {
    metricsDb.event("principal:a", "session", { engine: "antigravity", id: "acp" });
    metricsDb.event("principal:a", "usage", { inputTokens: 80000 });
    metricsDb.store.saveTask({
      id: "old",
      conversationId: conversation.id,
      parentId: "principal:a",
      rootId: "project",
      engine: "codex",
      prompt: "Synthetic",
      state: "completed",
      depth: 1,
      editing: false,
      generation: 0,
      createdAt: conversation.createdAt,
      updatedAt: "2026-11-10T00:00:00Z",
    });
    const result = readMetrics(metricsDb.store.db);
    expect(result.usage).toEqual([]);
    expect(result.delegates[0]).toMatchObject({
      approximate: true,
      durationMs: 0,
      timedCount: 0,
    });
    expect(result.approximate).toBe(true);
  } finally {
    await metricsDb.done();
  }
});

test("maintenance applies retention without deleting history or other metrics", async () => {
  const metricsDb = await database();
  try {
    const old = new Date(Date.now() - 31 * 86400000).toISOString();
    metricsDb.event("a", "tool", {}, old);
    metricsDb.event("a", "tool", {}, new Date().toISOString());
    metricsDb.event("a", "usage", {}, old);
    const ancient = new Date(Date.now() - 91 * 86400000).toISOString();
    metricsDb.event("a", "call", {}, ancient);
    metricsDb.event("a", "dictation", {}, old);
    metricsDb.store.addMessage("a", "call:historical", { role: "user", content: "Saved voice transcript" });
    metricsDb.store.setPreference("keep", "saved");
    metricsDb.store.close();
    const reopened = new Store(metricsDb.path);
    try {
      expect(reopened.db.query("SELECT count(*) AS n FROM events").get()).toEqual({ n: 5 });
      await maintainDatabase(reopened.db, async () => {});
      expect(
        reopened.db.query("SELECT kind FROM events ORDER BY id").all(),
      ).toEqual([{ kind: "tool" }, { kind: "usage" }, { kind: "dictation" }]);
      expect(reopened.preference("keep")).toBe("saved");
      expect(reopened.messages("a")[0]?.text).toBe("Saved voice transcript");
      const indexes = reopened.db.query("PRAGMA index_list(events)").all() as {
        name: string;
      }[];
      expect(indexes.map((index) => index.name)).toContain(
        "events_conversation",
      );
      expect(indexes.map((index) => index.name)).toContain("events_kind_at");
    } finally {
      reopened.close();
    }
  } finally {
    await metricsDb.done();
  }
});

test("an anonymous principal and the native session found next count as one session", async () => {
  const metricsDb = await database();
  try {
    metricsDb.event("principal:old", "session", { engine: "claude", id: "" });
    metricsDb.event("principal:old", "usage", { inputTokens: 100, cumulative: true });
    metricsDb.event("principal:new", "session", { engine: "claude", id: "native" });
    metricsDb.event("principal:new", "usage", { inputTokens: 120, cumulative: true });
    const { usage, models } = readMetrics(metricsDb.store.db);
    expect(usage.reduce((sum, bucket) => sum + (bucket.inputTokens ?? 0), 0)).toBe(120);
    expect(models.reduce((sum, bucket) => sum + bucket.sessions, 0)).toBe(1);
  } finally {
    await metricsDb.done();
  }
});

test("anonymous principals in a row stay one session and never join a native session already known", async () => {
  const consecutive = await database();
  const interleaved = await database();
  const countSessions = (store: Store) => readMetrics(store.db).models.reduce((sum, bucket) => sum + bucket.sessions, 0);
  try {
    for (const [actor, id, inputTokens] of [["principal:1", "", 100], ["principal:2", "", 110], ["principal:3", "native", 120]] as const) {
      consecutive.event(actor, "session", { engine: "claude", id });
      consecutive.event(actor, "usage", { inputTokens, cumulative: true });
    }
    expect(countSessions(consecutive.store)).toBe(1);
    for (const [actor, id, inputTokens] of [["principal:1", "native", 100], ["principal:2", "", 30], ["principal:1", "native", 120]] as const) {
      interleaved.event(actor, "session", { engine: "claude", id });
      interleaved.event(actor, "usage", { inputTokens, cumulative: true });
    }
    expect(countSessions(interleaved.store)).toBe(2);
  } finally {
    await consecutive.done();
    await interleaved.done();
  }
});

for (const [order, activeRootId, expected] of [
  [["a", "b"], "a", 100],
  [["a", "b", "a-again"], "elsewhere", 300],
] as const)
  test(`restored usage follows the ${activeRootId} folder session and then event order`, () => {
    const records = {
      a: { actorId: "principal:1", nativeId: "native-a", inputTokens: 100 },
      b: { actorId: "principal:2", nativeId: "native-b", inputTokens: 200 },
      "a-again": { actorId: "principal:3", nativeId: "native-a", inputTokens: 300 },
    };
    const saved = order.map((name) => {
      const { actorId, nativeId, inputTokens } = records[name];
      return { actorId, record: normalizeUsage({ inputTokens }, undefined, { ...meta, engine: "codex", nativeId }) };
    });
    const main = { id: "principal:main", engine: "codex" } as Parameters<typeof restoreUsage>[1];
    const activeNativeId = activeRootId === "a" ? "native-a" : undefined;
    const { usageByActor } = restoreUsage(saved, main, activeNativeId);
    expect(usageByActor.get(main.id)?.inputTokens).toBe(expected);
  });

test("a principal that replaces a restored one before reporting does not duplicate its session", async () => {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "state/db");
  const adapters = fakeAdapters();
  let core = createCoordinator(new Store(path), workspace, adapters);
  try {
    await core.send("Synthetic");
    adapters.codex.sessions.at(-1)!.sink.emit({ type: "usage", usage: { inputTokens: 100, cumulative: true } });
    const id = core.conversation.id;
    await core.shutdown();
    core = createCoordinator(new Store(path), workspace, adapters, { resumeId: id });
    await core.switch("codex", { mode: "plan" });
    adapters.codex.sessions.at(-1)!.sink.emit({ type: "usage", usage: { inputTokens: 120, cumulative: true } });
    expect([...core.usage.values()].map((usage) => usage.inputTokens)).toEqual([120]);
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("occupancy-only reports update the live meter without a row each", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(new Store(join(sandbox.directory, "state/db")), await loadWorkspace(sandbox.repo), adapters);
  try {
    await core.send("Synthetic");
    const emit = (usage: object) => adapters.codex.sessions.at(-1)!.sink.emit({ type: "usage", usage });
    const rows = () => (core.store.db.query("SELECT count(*) n FROM events WHERE kind='usage'").get() as { n: number }).n;
    emit({ inputTokens: 100, cumulative: true, contextTokens: 100, contextWindow: 1000 });
    const before = rows();
    emit({ contextTokens: 400 });
    emit({ contextTokens: 700 });
    expect(rows()).toBe(before);
    expect(core.usage.get(core.main.id)).toMatchObject({ inputTokens: 100, contextTokens: 700, contextWindow: 1000 });
    emit({ inputTokens: 150, cumulative: true });
    expect(rows()).toBe(before + 1);
    expect(core.usage.get(core.main.id)).toMatchObject({ inputTokens: 150, contextTokens: 700 });
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("live session usage survives switches and restart without duplicate cumulative totals", async () => {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "state/db");
  const adapters = fakeAdapters();
  let core = createCoordinator(new Store(path), workspace, adapters);
  try {
    await core.send("Synthetic");
    const oldActor = core.main.id;
    adapters.codex.sessions
      .at(-1)!
      .sink.emit({
        type: "usage",
        usage: { inputTokens: 100, outputTokens: 20, cumulative: true },
      });
    await core.switch("codex", { mode: "plan" });
    adapters.codex.sessions
      .at(-1)!
      .sink.emit({
        type: "usage",
        usage: { inputTokens: 120, outputTokens: 25, cumulative: true },
      });
    expect(core.usage.has(oldActor)).toBe(false);
    expect(
      [...core.usage.values()].reduce(
        (sum, usage) => sum + (usage.inputTokens ?? 0),
        0,
      ),
    ).toBe(120);
    const id = core.conversation.id;
    await core.shutdown();
    core = createCoordinator(new Store(path), workspace, adapters, { resumeId: id });
    expect([...core.usage.values()].map((usage) => usage.inputTokens)).toEqual([120]);
    expect(core.usage.get(core.main.id)?.inputTokens).toBe(120);
    await core.send("Synthetic follow-up");
    adapters.codex.sessions
      .at(-1)!
      .sink.emit({
        type: "usage",
        usage: { inputTokens: 150, outputTokens: 30, cumulative: true },
      });
    const latest = core.store.db
      .query(
        "SELECT payload_json AS data FROM events WHERE kind='usage' ORDER BY id DESC LIMIT 1",
      )
      .get() as { data: string };
    expect((JSON.parse(latest.data) as UsageRecord).delta.inputTokens).toBe(30);
    expect(core.usage.get(core.main.id)?.inputTokens).toBe(150);
    expect(
      readMetrics(core.store.db).usage.reduce(
        (sum, usage) => sum + (usage.inputTokens ?? 0),
        0,
      ),
    ).toBe(150);
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("delegate lifecycle, discovered native ids, permissions, errors and call/dictation telemetry persist", async () => {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const adapters = fakeAdapters();
  const store = new Store(join(sandbox.directory, "state/db"));
  const core = createCoordinator(store, workspace, adapters);
  try {
    adapters.claude.hold = true;
    const task = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Synthetic",
    });
    await until(() => !!adapters.claude.sessions[0]?.wait);
    const native = adapters.claude.sessions[0]!;
    native.session.id = "discovered-id";
    native.sink.emit({ type: "session", id: "discovered-id" });
    native.sink.emit({
      type: "subagent",
      id: "child",
      title: "Synthetic",
      state: "running",
    });
    const answer = native.sink.ask({
      id: "question",
      title: "Synthetic",
      detail: "",
    });
    core.answer(core.permissions[0]!.id, { allow: false });
    await answer;
    await core.interruptTask(task.id);
    const saved = core.tasks.find((item) => item.id === task.id)!;
    expect(saved.nativeId).toBe("discovered-id");
    expect(saved.startedAt).toBeDefined();
    expect(saved.completedAt).toBeDefined();
    expect(
      store.db
        .query("SELECT COUNT(*) AS n FROM events WHERE kind='permission'")
        .get(),
    ).toEqual({ n: 2 });
    expect(
      store.db
        .query("SELECT COUNT(*) AS n FROM events WHERE kind='subagent'")
        .get(),
    ).toEqual({ n: 2 });
    adapters.antigravity.failOpen = true;
    const failed = await core.spawn(core.main.id, {
      engine: "antigravity",
      prompt: "Synthetic failure",
    });
    await until(
      () =>
        core.tasks.find((item) => item.id === failed.id)?.state === "failed",
    );
    expect(
      store.db
        .query("SELECT COUNT(*) AS n FROM events WHERE kind='error'")
        .get(),
    ).toEqual({ n: 1 });
    await core.openCall({ engine: "codex" });
    await core.closeCall();
    core.recordDictation({
      startedAt: "2026-11-10T00:00:00Z",
      completedAt: "2026-11-10T00:00:02Z",
      characters: 5,
      outcome: "completed",
    });
    expect(
      store.db
        .query("SELECT COUNT(*) AS n FROM events WHERE kind='call'")
        .get(),
    ).toEqual({ n: 2 });
    expect(
      store.db
        .query("SELECT COUNT(*) AS n FROM events WHERE kind='dictation'")
        .get(),
    ).toEqual({ n: 1 });
    const completedAt = saved.completedAt;
    await core.send("Synthetic principal turn");
    adapters.codex.sessions.at(-1)!.sink.emit({ type: "subagent", id: "background-child", title: "Synthetic", state: "running", background: true });
    await core.shutdown();
    const reopened = new Store(join(sandbox.directory, "state/db"));
    try {
      expect(
        reopened.tasks(core.conversation.id).find((item) => item.id === task.id)
          ?.completedAt,
      ).toBe(completedAt);
      const ended = reopened.db.query("SELECT payload_json AS data FROM events WHERE kind='subagent' AND json_extract(payload_json,'$.id')='background-child' ORDER BY id DESC LIMIT 1").get() as { data: string };
      expect(JSON.parse(ended.data).state).toBe("cancelled");
    } finally {
      reopened.close();
    }
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("RTK time ranges use weighted savings and exclude the upper day boundary", () => {
  const result = aggregateRtkSavings(
    {
      tokens: 60,
      percent: 15,
      daily: [
        {
          day: "2026-11-09",
          commands: 1,
          inputTokens: 100,
          outputTokens: 50,
          tokens: 50,
          percent: 50,
        },
        {
          day: "2026-11-10",
          commands: 3,
          inputTokens: 300,
          outputTokens: 290,
          tokens: 10,
          percent: 10 / 3,
        },
      ],
    },
    { since: "2026-11-10", until: "2026-11-11" },
  );
  expect(result.tokens).toBe(10);
  expect(result.commands).toBe(3);
  expect(result.percent).toBeCloseTo(10 / 3);
});

test("Usage footer deduplicates native sessions across actors while keeping engines and unknown costs distinct", () => {
  const rows = [
    {
      id: "old",
      usage: {
        nativeId: "same",
        engine: "claude" as const,
        inputTokens: 100,
        costUsd: 1,
      },
    },
    {
      id: "new",
      usage: {
        nativeId: "same",
        engine: "claude" as const,
        inputTokens: 120,
        costUsd: 1.2,
      },
    },
    {
      id: "delegate",
      usage: { nativeId: "same", engine: "codex" as const, inputTokens: 10 },
    },
  ];
  expect(sumUsage(rows, "inputTokens")).toEqual({ value: 130, partial: false });
  expect(sumUsage(rows, "costUsd")).toEqual({ value: 1.2, partial: true });
  expect(sumUsage([], "costUsd")).toEqual({ value: undefined, partial: false });
});

test("a conversation counts one session even when its first event had no native id", async () => {
  const metricsDb = await database();
  try {
    const session = (id: string) => ({ version: 2, engine: "claude", id, projectId: "project" });
    metricsDb.event("principal:0", "session", session(""));
    metricsDb.event("principal:0", "usage", { ...normalizeUsage({ inputTokens: 1 }, undefined, { ...meta, nativeId: undefined }) });
    metricsDb.event("principal:0", "session", { ...session("native"), capabilities: { selectedModel: "sonnet", effort: "high" } });
    metricsDb.event("principal:0", "usage", { ...normalizeUsage({ inputTokens: 2 }, undefined, meta) });
    metricsDb.event("principal:0", "session", session(""));
    const models = readMetrics(metricsDb.store.db).models;
    expect(models.reduce((sum, bucket) => sum + bucket.sessions, 0)).toBe(1);
    expect(models[0]).toMatchObject({ model: "sonnet", effort: "high" });
  } finally {
    await metricsDb.done();
  }
});

test("usage is grouped by the local day of the machine", async () => {
  const previousZone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "America/Sao_Paulo";
  const metricsDb = await database();
  try {
    metricsDb.event("principal:0", "usage", { ...normalizeUsage({ inputTokens: 1 }, undefined, meta) }, "2026-11-11T01:30:00.000Z");
    expect(readMetrics(metricsDb.store.db).usage[0]?.day).toBe("2026-11-10");
  } finally {
    process.env.TZ = previousZone;
    await metricsDb.done();
  }
});

test("performance samples are scoped, preserve missing measurements and compute nearest-rank p95", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "metrics.db"));
  try {
    store.saveConversation(conversation);
    expect(readMetrics(store.db).performance).toBeUndefined();
    const sample = { kind: "git" as const, projectId: "first", commands: 6, shared: 3 };
    for (let durationMs = 1; durationMs <= 20; durationMs++)
      store.event(conversation.id, "principal", "performance", { ...sample, durationMs });
    store.event(conversation.id, "principal", "performance", { ...sample, projectId: "second", durationMs: 900 });
    store.event(conversation.id, "principal", "performance", { kind: "bridge", projectId: "first", recovered: true });
    store.event(conversation.id, "principal", "performance", { kind: "goal", projectId: "first", automatic: true, progressed: false });
    const summary = readMetrics(store.db, { projectId: "first" }).performance;
    expect(summary).toMatchObject({
      gitCommands: 120, gitShared: 60, gitP95Ms: 19, gitRefreshes: 20,
      bridgeFailures: 1, bridgeRecoveries: 1, stalledTurns: 1, automaticTurns: 1,
    });
    expect(summary?.peakBytes).toBeUndefined();
    expect(readMetrics(store.db, { until: "2000-01-01" }).performance).toBeUndefined();
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("performance compares adjacent windows without attributing missing memory counters to zero", async () => {
  const metrics = await database();
  const sample = { kind: "resources", projectId: "first", samples: 4, peakBytes: 900, peakBuilds: 2, critical: 1 };
  try {
    metrics.event("principal", "performance", { ...sample, memoryKills: 2 }, "2026-11-01");
    metrics.event("principal", "performance", { ...sample, projectId: "second", memoryKills: 5 }, "2026-11-05");
    metrics.event("principal", "performance", { ...sample, peakBytes: 500 }, "2026-11-08");
    metrics.event("principal", "performance", { ...sample, memoryKills: 4 }, "2026-11-15");
    const periods = readMetrics(metrics.store.db, {
      projectId: "first", previousSince: "2026-11-01", since: "2026-11-08", until: "2026-11-15",
    });
    expect(periods.previousPerformance).toMatchObject({ resourceSamples: 4, peakBytes: 900, memoryKills: 2 });
    expect(periods.performance).toMatchObject({ resourceSamples: 4, peakBytes: 500, criticalSamples: 1 });
    expect(periods.performance?.memoryKills).toBeUndefined();
  } finally {
    await metrics.done();
  }
});
