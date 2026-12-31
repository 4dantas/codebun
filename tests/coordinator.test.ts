import { createCoordinator, type LocalCoordinator } from "../src/composition/local-coordinator";
import { test, expect, spyOn } from "bun:test";
import { Database, SQLiteError } from "bun:sqlite";
import { join } from "node:path";
import { deferred } from "../src/adapters/engines/rpc";
import { fixture, fakeAdapters, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { parseStep } from "../src/domain/tool-step";
import { engines } from "../src/domain/types";
import type { AgentUsage, EngineAdapter, EngineId } from "../src/domain/types";
async function setup() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, workspace, adapters);
  return { ...sandbox, workspace, store, adapters, core };
}

test("the first text fragment is visible in the change notification before later fragments flush", async () => {
  const harness = await setup();
  harness.adapters.codex.hold = true;
  const sending = harness.core.send("Stream a response");
  try {
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    const changes: (string | undefined)[] = [];
    harness.core.on("change", () => changes.push(harness.core.messages().at(-1)?.text));
    native.sink.emit({ type: "reasoning", text: "Thinking" });
    native.sink.emit({ type: "text", text: "" });
    native.sink.emit({ type: "text", text: "First" });
    expect(changes).toEqual(["Thinking", "First"]);
    const firstRow = harness.core.messages().at(-1)!;
    native.sink.emit({ type: "text", text: " and second" });
    expect(changes).toEqual(["Thinking", "First"]);
    expect(harness.core.messages().at(-1)).toEqual(firstRow);

    await until(() => changes.at(-1) === "First and second");
    expect(harness.core.messages().at(-1)).toEqual({ ...firstRow, text: "First and second" });
    native.sink.emit({ type: "text", text: " and last" });
    native.wait!.resolve({ text: "First and second and last", status: "completed" });
    expect(await sending).toBe(true);
    expect(harness.core.messages().slice(-2).map(({ role, text }) => [role, text])).toEqual([
      ["reasoning", "Thinking"],
      ["assistant", "First and second and last"],
    ]);
  } finally {
    harness.adapters.codex.sessions[0]?.wait?.resolve({ text: "", status: "cancelled" });
    await sending.catch(() => {});
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a streamed response waits for another SQLite writer without blocking the event loop", async () => {
  const harness = await setup();
  const other = new Database(harness.store.path);
  harness.adapters.codex.hold = true;
  const sending = harness.core.send("Stream a response");
  try {
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    native.sink.emit({ type: "text", text: "First" });
    const writes = harness.store.writes;
    const flush = spyOn(harness.store, "flushMessages");
    other.exec("BEGIN IMMEDIATE");
    native.sink.emit({ type: "text", text: " and second" });
    await until(() => flush.mock.calls.some(([rows, wait]) => rows.length > 0 && !wait));
    expect(harness.core.messages().at(-1)?.text).toBe("First");
    expect(harness.store.writes).toBe(writes);
    other.exec("ROLLBACK");

    await until(() => harness.core.messages().at(-1)?.text === "First and second");
    expect(harness.store.writes).toBe(writes + 1);
    native.sink.emit({ type: "text", text: " and last" });
    other.exec("BEGIN IMMEDIATE");
    native.wait!.resolve({ text: "First and second and last", status: "completed" });
    await Bun.sleep(10);
    expect(harness.core.messages().at(-1)?.text).toBe("First and second");
    other.exec("ROLLBACK");
    expect(await sending).toBe(true);
    expect(harness.core.messages().at(-1)?.text).toBe("First and second and last");
    const textWrites = 2;
    const metadataWrites = 1;
    expect(harness.core.messages().at(-1)?.sender?.reply?.durationMs).toBeNumber();
    expect(harness.store.writes).toBe(writes + textWrites + metadataWrites);
  } finally {
    other.close();
    harness.adapters.codex.sessions[0]?.wait?.resolve({ text: "", status: "cancelled" });
    await sending.catch(() => {});
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("stopMain interrupts live delegates when the principal is idle, and removeGoal clears goal mode", async () => {
  const harness = await setup();
  try {
    harness.adapters.claude.hold = true;
    const task = await harness.core.spawn(harness.core.main.id, { engine: "claude", prompt: "Wait" });
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    expect(harness.core.main.busy).toBeUndefined();
    await harness.core.stopMain();
    expect(harness.core.tasks.find((item) => item.id === task.id)?.state).toBe("cancelled");

    await harness.core.configure({ mode: "goal" });
    harness.core.conversation.goal = { objective: "Finish this objective", status: "paused", turns: 0 };
    expect(harness.core.conversation.goal).toBeDefined();
    await harness.core.removeGoal();
    expect(harness.core.conversation.goal).toBeUndefined();
    expect(harness.core.conversation.mode).toBe("auto");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("stop can cancel the principal while its first session is opening", async () => {
  const harness = await setup();
  try {
    const opening = deferred<void>();
    const release = deferred<void>();
    const original = harness.adapters.codex.open.bind(harness.adapters.codex);
    harness.adapters.codex.open = async (...args) => {
      opening.resolve();
      await release.promise;
      return original(...args);
    };
    const sending = harness.core.send("Cancel while connecting");
    await opening.promise;
    expect(harness.core.main.state).toBe("starting");
    const stopping = harness.core.stopMain();
    release.resolve();
    await stopping;
    expect(await sending).toBe(false);
    expect(harness.adapters.codex.sessions[0]?.prompts).toHaveLength(0);
    expect(harness.core.main.state).toBe("idle");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("switch cancels a pending principal connection and opens the target engine", async () => {
  const harness = await setup();
  const release = deferred<void>();
  try {
    const opening = deferred<void>();
    const original = harness.adapters.codex.open.bind(harness.adapters.codex);
    harness.adapters.codex.open = async (...args) => {
      const session = await original(...args);
      opening.resolve();
      await release.promise;
      return session;
    };
    const previous = harness.core.main;
    const sending = harness.core.send("Switch while connecting");
    await opening.promise;
    expect(previous.state).toBe("starting");
    expect(previous.session).toBeUndefined();
    const pending = harness.adapters.codex.sessions[0]!;
    const close = spyOn(pending.session, "close");

    const switching = harness.core.switch("claude");
    await until(() => previous.state === "cancelling");
    release.resolve();
    await switching;

    expect(await sending).toBe(false);
    expect(pending.prompts).toHaveLength(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(previous.session).toBeUndefined();
    expect(harness.core.main.id).not.toBe(previous.id);
    expect(harness.core.main.engine).toBe("claude");
    expect(harness.core.main.state).toBe("idle");
    expect(harness.core.conversation.engine).toBe("claude");
    expect(harness.adapters.claude.sessions).toHaveLength(1);
    expect(harness.core.main.session).toBe(harness.adapters.claude.sessions[0]!.session);
    expect(await harness.core.send("Continue after switching")).toBe(true);
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(1);
  } finally {
    release.resolve();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("changing model waits for the exclusive writer before resuming the same thread", async () => {
  const harness = await setup();
  const closing = deferred<void>();
  const releaseWriter = deferred<void>();
  try {
    expect(await harness.core.send("Keep this history")).toBe(true);
    const conversation = harness.core.conversation.id;
    const root = harness.core.conversation.workspace.activeRootId;
    const previous = harness.core.main.session!;
    const saved = harness.store.native(conversation, `principal:${root}`, "codex");
    expect(saved?.id).toBe(previous.id);
    let activeWriter = true;
    const close = previous.close.bind(previous);
    previous.close = async () => {
      closing.resolve();
      await releaseWriter.promise;
      await close();
      activeWriter = false;
    };
    const originalOpen = harness.adapters.codex.open.bind(harness.adapters.codex);
    const open = spyOn(harness.adapters.codex, "open").mockImplementation(async (options, sink) => {
      if (options.resume === previous.id && activeWriter)
        throw new Error(`thread ${previous.id} already has an active writer`);
      return originalOpen(options, sink);
    });

    const switching = harness.core.configure({ model: "fixture" });
    await Promise.race([closing.promise, switching]);
    expect(open).not.toHaveBeenCalled();
    releaseWriter.resolve();
    await switching;

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ resume: previous.id, model: "fixture" });
    expect(harness.core.main.session?.id).toBe(previous.id);
    expect(harness.core.conversation.id).toBe(conversation);
    expect(harness.store.native(conversation, `principal:${root}`, "codex")).toEqual(saved);
    expect(await harness.core.send("Continue the thread")).toBe(true);
    expect(harness.core.messages().filter((row) => row.role === "user").map((row) => row.text))
      .toEqual(["Keep this history", "Continue the thread"]);
  } finally {
    releaseWriter.resolve();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("a failed model connection leaves the original thread available on the next send", async () => {
  const harness = await setup();
  try {
    expect(await harness.core.send("Before changing model")).toBe(true);
    const previous = harness.core.main;
    const threadId = previous.session!.id;
    const close = spyOn(previous.session!, "close");
    harness.adapters.codex.failOpen = true;
    await expect(harness.core.configure({ model: "fixture" })).rejects.toThrow("Cannot connect");
    expect(close).toHaveBeenCalledTimes(1);
    expect(harness.core.main).toBe(previous);
    expect(previous.session).toBeUndefined();
    expect(harness.core.conversation.model).toBeUndefined();

    harness.adapters.codex.failOpen = false;
    expect(await harness.core.send("Continue on the previous model")).toBe(true);
    expect(harness.adapters.codex.sessions.at(-1)?.options.resume).toBe(threadId);
    expect(harness.core.main.session?.id).toBe(threadId);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("an unconfirmed close blocks a new writer and keeps the session for reconciliation", async () => {
  const harness = await setup();
  try {
    expect(await harness.core.send("Keep the current writer")).toBe(true);
    const previous = harness.core.main.session!;
    const close = spyOn(previous, "close").mockRejectedValueOnce(new Error("Shutdown unconfirmed"));
    const open = spyOn(harness.adapters.codex, "open");

    await expect(harness.core.configure({ model: "fixture" })).rejects.toThrow("Shutdown unconfirmed");
    expect(open).not.toHaveBeenCalled();
    expect(harness.core.main.session).toBe(previous);
    expect(harness.core.main.state).toBe("unknown");

    await harness.core.acknowledgeReconciliation();
    expect(close).toHaveBeenCalledTimes(2);
    await harness.core.configure({ model: "fixture" });
    expect(open.mock.calls[0]?.[0].resume).toBe(previous.id);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("a failed cross-engine handoff retains both uncertain writers until reconciliation", async () => {
  const harness = await setup();
  try {
    await harness.core.send("Before handoff");
    const previous = harness.core.main;
    const closePrevious = spyOn(previous.session!, "close").mockRejectedValueOnce(new Error("Old writer is busy"));
    const open = harness.adapters.claude.open.bind(harness.adapters.claude);
    let closeAttempts = 0;
    spyOn(harness.adapters.claude, "open").mockImplementation(async (options, sink) => {
      const candidate = await open(options, sink);
      const close = candidate.close.bind(candidate);
      candidate.close = async () => {
        if (++closeAttempts === 1) throw new Error("New writer is busy");
        await close();
      };
      return candidate;
    });
    await expect(harness.core.switch("claude")).rejects.toThrow("New writer is busy");
    expect(harness.core.main).toBe(previous);
    expect(previous.state).toBe("unknown");
    await harness.core.acknowledgeReconciliation();
    expect(closeAttempts).toBe(2);
    expect(closePrevious).toHaveBeenCalledTimes(2);
    expect(await harness.core.send("Continue")).toBe(true);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a failed promotion transaction closes the candidate and preserves the previous principal", async () => {
  const harness = await setup();
  const { core, store, adapters } = harness;
  try {
    await core.send("Before promotion");
    const previous = core.main;
    const previousEngine = store.preference("engine");
    const open = adapters.claude.open.bind(adapters.claude);
    const closeCandidate = spyOn(core, "closePrincipalSession");
    let closeNativeCandidate: ReturnType<typeof spyOn> | undefined;
    spyOn(adapters.claude, "open").mockImplementation(async (options, sink) => {
      const candidate = await open(options, sink);
      closeNativeCandidate = spyOn(candidate, "close");
      return candidate;
    });
    store.db.exec(`
      CREATE TEMP TRIGGER fail_principal_switch BEFORE INSERT ON events
      WHEN NEW.kind = 'switch'
      BEGIN SELECT RAISE(ABORT, 'promotion transaction failed'); END
    `);
    const failure = await core.switch("claude").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SQLiteError);
    expect(failure).toMatchObject({ message: "promotion transaction failed" });
    expect(closeCandidate.mock.calls.map(([actor]) => actor.engine)).toEqual(["codex", "claude"]);
    expect(closeNativeCandidate).toHaveBeenCalledTimes(1);
    expect(core.main).toBe(previous);
    expect([...core.actors.values()]).toEqual([previous]);
    expect(store.conversations(core.conversation.workspace.id)[0]).toMatchObject({
      engine: previous.engine,
      generation: previous.generation,
    });
    expect(store.preference("engine")).toBe(previousEngine);
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

function usageReport(engine: EngineId, usedPercent: number): AgentUsage {
  return {
    engine,
    checkedAt: new Date().toISOString(),
    status: "available",
    windows: [{ name: "Session", usedPercent }],
  };
}
test.each(["auto", "goal", "plan"] as const)(
  "%s routes principal questions to the UI while delegates run",
  async (mode) => {
    const harness = await setup();
    try {
      await harness.core.switch("claude", { mode });
      const principal = harness.adapters.claude.sessions[0]!;
      harness.adapters.antigravity.hold = true;
      const task = await harness.core.spawn(harness.core.main.id, {
        engine: "antigravity",
        prompt: "Analyze",
      });
      await until(() => !!harness.adapters.antigravity.sessions[0]?.wait);
      if (mode === "plan")
        expect(principal.options.instructions).toContain(
          "without editing files",
        );
      const answer = principal.sink.ask({
        id: "question",
        title: "Choose",
        detail: "Which file?",
      });
      expect(harness.core.permissions).toHaveLength(1);
      harness.core.answer(harness.core.permissions[0]!.id, {
        allow: true,
        text: "main.txt",
      });
      expect(await answer).toEqual({ allow: true, text: "main.txt" });
      await harness.core.interruptTask(task.id);
    } finally {
      await harness.core.shutdown();
      await harness.cleanup();
    }
  },
);
const handoffCount = engines.length * (engines.length - 1);
const timeoutPerHandoffMs = 250;

test("all engine handoffs preserve the conversation and fence superseded principals", async () => {
  const harness = await setup();
  try {
    await harness.core.send("Keep the user's goal");
    for (const from of engines)
      for (const to of engines) {
        if (from === to) continue;
        if (harness.core.main.engine !== from) await harness.core.switch(from);
        const previous = harness.core.main.id;
        await harness.core.switch(to);
        expect(harness.core.main.engine).toBe(to);
        expect(() => harness.core.actor(previous)).toThrow("anterior");
        await harness.core.send("Continue this goal");
        const native = harness.adapters[to].sessions.at(-1)!;
        if (!native.options.resume)
          expect(native.prompts.at(-1)).toContain("Keep the user's goal");
      }
    expect(
      harness.store.messages(harness.core.conversation.id).filter((m) => m.role === "user")
        .length,
    ).toBe(1 + handoffCount);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
}, handoffCount * timeoutPerHandoffMs);
test("switch cancels old principal safely while a mixed delegate continues", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    harness.adapters.antigravity.hold = true;
    const main = harness.core.send("main work");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const child = await harness.core.spawn(harness.core.main.id, {
      engine: "antigravity",
      prompt: "independent analysis",
    });
    await until(() => !!harness.adapters.antigravity.sessions[0]?.wait);
    harness.core.message(child.id, "principal", "delegado enviou uma atualização");
    const update = harness.store.messages(harness.core.conversation.id).find((row) => row.text.includes("delegado enviou uma atualização"));
    expect(update?.role).toBe("assistant");
    expect(update?.sender).toEqual({ id: child.id, name: child.name!, engine: "antigravity" });
    await harness.core.switch("claude");
    await main;
    expect(harness.core.tasks.find((t) => t.id === child.id)?.state).toBe("running");
    harness.adapters.antigravity.sessions[0]!.wait!.resolve({
      text: "analysis done",
      status: "completed",
    });
    await until(
      () => harness.core.tasks.find((t) => t.id === child.id)?.state === "completed",
    );
    expect(harness.core.main.engine).toBe("claude");
    expect(harness.core.main.inbox.join(" ")).toContain("analysis done");
    const report = harness.core.messages().find((row) => row.text === "analysis done");
    expect(report?.role).toBe("assistant");
    expect(report?.sender).toEqual({ id: child.id, name: child.name!, engine: "antigravity" });
    expect(report?.actorId).toBe(harness.core.main.id);
    expect(report?.engine).toBe("antigravity");
    expect(report?.text).toBe("analysis done");
    expect(harness.adapters.antigravity.sessions[0]!.options.instructions).toContain("language of the user request (or of the task prompt in a fresh session)");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("two-level nesting and global queue support coordinator/reviewer workflows", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    const parent = await harness.core.spawn(harness.core.main.id, {
      prompt: "synthesizer",
    });
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const reviewer = await harness.core.spawn(parent.id, { prompt: "reviewer" });
    await until(
      () => harness.core.tasks.find((t) => t.id === reviewer.id)?.state === "running",
    );
    await expect(
      harness.core.spawn(reviewer.id, { prompt: "too deep" }),
    ).rejects.toThrow("níveis");
    await harness.core.spawn(parent.id, { prompt: "reviewer two" });
    const queued = await harness.core.spawn(parent.id, { prompt: "reviewer three" });
    expect(harness.core.tasks.find((t) => t.id === queued.id)?.state).toBe("queued");
    await until(
      () =>
        harness.adapters.codex.sessions.length === 3 &&
        harness.adapters.codex.sessions.every((nativeSession) => !!nativeSession.wait),
    );
    for (const nativeSession of harness.adapters.codex.sessions)
      nativeSession.wait?.resolve({ text: "done", status: "completed" });
    await until(() => !!harness.adapters.codex.sessions[3]?.wait);
    harness.adapters.codex.sessions[3]!.wait?.resolve({
      text: "last",
      status: "completed",
    });
    await until(() => harness.core.tasks.every((t) => t.state === "completed"));
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
test("failed target connection retains principal and restart never redispatches uncertain tasks", async () => {
  const harness = await setup();
  try {
    await harness.core.send("context");
    const id = harness.core.main.id;
    harness.adapters.claude.failOpen = true;
    await expect(harness.core.switch("claude")).rejects.toThrow("Cannot connect");
    expect(harness.core.main.id).toBe(id);
    const conversation = harness.core.conversation;
    const task = await harness.core.spawn(id, { prompt: "queued" });
    harness.store.saveTask({ ...task, state: "running" });
    await until(() => harness.core.tasks.every((t) => t.state === "completed"));
    harness.store.saveTask({ ...task, state: "running" });
    const restored = createCoordinator(harness.store, harness.workspace, harness.adapters, { resumeId: conversation.id });
    expect(restored.tasks.find((t) => t.id === task.id)?.state).toBe("unknown");
    expect(harness.adapters.codex.sessions.length).toBe(2);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("fresh reviewers cannot retrieve parent chat through shared context or history", async () => {
  const harness = await setup();
  try {
    await harness.core.send("PARENT_ONLY_MARKER");
    harness.adapters.codex.hold = true;
    const task = await harness.core.spawn(harness.core.main.id, {
      prompt: "Read only the assigned document",
      fresh: true,
    });
    await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
    const actor = harness.core.actor(task.id);
    expect(harness.core.context(actor)).not.toContain("PARENT_ONLY_MARKER");
    expect(
      harness.store.search(harness.core.conversation.id, "PARENT_ONLY_MARKER", actor.id),
    ).toHaveLength(0);
    expect(harness.core.manages(actor.id, task.id)).toBe(false);
    await harness.core.interruptTask(task.id);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("only the current principal can incorporate the exact reviewed delegate revision", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    harness.adapters.claude.hold = true;
    const task = await harness.core.spawn(harness.core.main.id, {
      prompt: "Edit the assigned file",
      editing: true,
    });
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const { writeFile, readFile } = await import("node:fs/promises");
    await writeFile(
      join(harness.adapters.codex.sessions[0]!.options.cwd, "main.txt"),
      "delegate output\n",
    );
    harness.adapters.codex.sessions[0]!.wait!.resolve({
      text: "Changed main.txt; no test runner in this fixture.",
      status: "completed",
    });
    await until(
      () =>
        !!harness.core.tasks.find((t) => t.id === task.id)?.changeSet?.resultCommit,
    );
    const originalPrincipal = harness.core.main.id;
    const revision = harness.core.tasks.find((t) => t.id === task.id)!.changeSet!
      .resultCommit!;
    await expect(
      harness.core.apply(originalPrincipal, task.id, revision),
    ).rejects.toThrow("Revise");
    harness.core.review(originalPrincipal, task.id);
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    await expect(harness.core.apply(originalPrincipal, task.id, revision)).rejects.toThrow();
    harness.adapters.claude.sessions[0]!.wait!.resolve({ text: '{"findings":[]}', status: "completed" });
    await until(() => harness.core.latestReview(task.id)?.state === "completed");
    harness.adapters.claude.hold = false;
    await harness.core.switch("claude");
    await expect(
      harness.core.apply(originalPrincipal, task.id, revision),
    ).rejects.toThrow("anterior");
    await expect(
      harness.core.apply(harness.core.main.id, task.id, revision),
    ).rejects.toThrow("Revise");
    harness.core.review(harness.core.main.id, task.id);
    expect((await harness.core.apply(harness.core.main.id, task.id, revision)).status).toBe(
      "applied",
    );
    expect(await readFile(join(harness.repo, "main.txt"), "utf8")).toBe(
      "delegate output\n",
    );
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a preferred engine is the default, an explicit engine still wins, and the principal hears the policy", async () => {
  const harness = await setup();
  let next: LocalCoordinator | undefined;
  try {
    await harness.core.send("Primeira");
    const principal = harness.adapters.codex.sessions[0]!;
    expect(principal.options.instructions).toContain("CODEBUN ORCHESTRATION");
    expect(principal.options.instructions).toContain("Delegate automatically");
    expect(principal.options.instructions).toContain("Write delegation prompts, task updates and results in the user's language");
    expect(principal.options.instructions).toContain(
      "claude: no profiles",
    );
    expect(principal.options.instructions).toContain(
      "set task (quick, implement",
    );
    const inherited = await harness.core.spawn(harness.core.main.id, { prompt: "auto" });
    expect(inherited.engine).toBe("codex");
    harness.core.setDelegation("claude");
    const preferred = await harness.core.spawn(harness.core.main.id, {
      prompt: "default goes to the preference",
      model: "codex-only-model",
    });
    expect(preferred.engine).toBe("claude");
    expect(preferred.model).toBeUndefined();
    const specialist = await harness.core.spawn(harness.core.main.id, {
      prompt: "long autonomous run",
      engine: "antigravity",
      model: "gemini-x",
    });
    expect(specialist).toMatchObject({
      engine: "antigravity",
      model: "gemini-x",
    });
    await until(() => harness.core.tasks.every((task) => task.state === "completed"));
    await harness.core.send("Segunda");
    await harness.core.send("Terceira");
    expect(principal.prompts[1]).toContain("the user prefers claude");
    expect(principal.prompts[2]).not.toContain("CODEBUN ORCHESTRATION");
    expect(harness.core.orchestration()).toContain(`Up to ${harness.core.maxActors - 1} delegates can run at once`);
    expect(harness.core.orchestration()).toContain("list the parts that do not depend on each other and spawn them together");
    expect(harness.core.orchestration()).toContain("When the user asks for more agents, re-plan");
    harness.core.setLimits({ maxActors: 6 });
    await harness.core.send("Quarta");
    expect(principal.prompts[3]).toContain("Up to 5 delegates can run at once");
    harness.core.setAutoDelegate(false);
    expect(harness.core.orchestration()).toContain(
      "Delegate only when the user asks",
    );
    await harness.core.shutdown();
    next = createCoordinator(
      new Store(join(harness.directory, "state/db")),
      harness.workspace,
      fakeAdapters(),
    );
    expect(next.delegation).toBe("claude");
    expect(next.autoDelegate).toBe(false);
  } finally {
    await next?.shutdown();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("auto policy uses the tightest known capacity and excludes disconnected engines", async () => {
  const harness = await setup();
  try {
    const codex = usageReport("codex", 25);
    const claude = usageReport("claude", 10);
    claude.windows.push({ name: "Week", remaining: 2, limit: 10 });
    const antigravity = usageReport("antigravity", 50);
    antigravity.windows.push({
      name: "Week",
      usedPercent: 100,
      resetsAt: "2026-11-11T12:00:00.000Z",
    });
    harness.core.usageReports = [codex, claude, antigravity];
    const policy = harness.core.orchestration();
    expect(policy).toContain("set task (quick, implement");
    expect(policy).toContain(
      "Among suitable models prefer more remaining capacity",
    );
    expect(policy).toContain(
      "propose_model_profile",
    );
    expect(policy).toContain(
      "pass avoid with the author's engine",
    );
    expect(policy).toContain(
      "codex: no profiles; capacity: ok.",
    );
    expect(policy).toContain(
      "claude: no profiles; capacity: high use.",
    );
    expect(policy).toContain(
      "antigravity: no profiles; capacity: exhausted (resets 2026-11-11T12:00:00.000Z).",
    );
    antigravity.status = "login-required";
    expect(harness.core.orchestration()).toContain("capacity: needs login");
    claude.status = "unavailable";
    codex.windows = [
      { name: "Unknown", usedPercent: NaN },
      { name: "Unbounded", remaining: 1, limit: Infinity },
      { name: "Credits", remaining: 20 },
      { name: "Invalid", remaining: 0, limit: 0 },
    ];
    antigravity.status = "error";
    expect(harness.core.orchestration()).not.toContain("capacity:");
    harness.core.engineEnabled = (engine) => engine === "codex";
    expect(harness.core.orchestration()).not.toContain("claude:");
    expect(harness.core.orchestration()).not.toContain("antigravity:");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("capacity policy is restated only at bucket boundaries, including exhaustion", async () => {
  const harness = await setup();
  let used = 1;
  try {
    for (const engine of engines)
      (harness.adapters[engine] as EngineAdapter).readUsage = async () => {
        const report = usageReport(engine, engine === "codex" ? used : 20);
        if (used >= 100)
          report.windows[0]!.resetsAt = new Date(used * 1000).toISOString();
        return report;
      };
    await harness.core.refreshUsage();
    await harness.core.send("First turn");
    const principal = harness.adapters.codex.sessions[0]!;
    expect(principal.options.instructions).toContain("capacity: ok");
    for (const [percent, bucket, changed] of [
      [79, "ok", false],
      [80, "high use", true],
      [99, "high use", false],
      [100, "exhausted", true],
      [105, "exhausted", false],
      [20, "ok", true],
    ] as const) {
      const before = harness.core.orchestration();
      used = percent;
      await harness.core.refreshUsage();
      expect(harness.core.orchestration() !== before).toBe(changed);
      expect(harness.core.orchestration()).toContain(`capacity: ${bucket}`);
      await harness.core.send(`Usage ${percent}`);
      expect(principal.prompts.at(-1)!.includes("CODEBUN ORCHESTRATION")).toBe(
        changed,
      );
    }
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("policy keeps the last capacity during a refresh and only streams bucket changes", async () => {
  const harness = await setup();
  const pending = Object.fromEntries(
    engines.map((engine) => [engine, deferred<AgentUsage>()]),
  ) as Record<EngineId, ReturnType<typeof deferred<AgentUsage>>>;
  try {
    harness.core.usageReports = engines.map((engine) => usageReport(engine, 85));
    const policy = harness.core.orchestration();
    for (const engine of engines)
      (harness.adapters[engine] as EngineAdapter).readUsage = () =>
        pending[engine].promise;
    const refresh = harness.core.refreshUsage();
    expect(harness.core.usageReports).toHaveLength(0);
    expect(harness.core.orchestration()).toBe(policy);
    await harness.core.send("Continue while usage is pending");
    expect(harness.adapters.codex.sessions[0]!.options.instructions).toContain(
      policy,
    );
    pending.claude.resolve(usageReport("claude", 99));
    await until(() => harness.core.usageReports.length === 1);
    expect(harness.core.orchestration()).toBe(policy);
    pending.codex.resolve(usageReport("codex", 79));
    await until(() => harness.core.usageReports.length === 2);
    expect(harness.core.orchestration()).not.toBe(policy);
    expect(harness.core.orchestration()).toContain("capacity: ok");
    expect(harness.core.orchestration()).toContain("capacity: high use");
    for (const engine of engines)
      if (engine !== "claude" && engine !== "codex") pending[engine].resolve(usageReport(engine, 90));
    await refresh;
  } finally {
    for (const engine of engines)
      pending[engine].resolve(usageReport(engine, 85));
    if (harness.core.usageLoading) await harness.core.refreshUsage();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test.each(["auto", "goal"] as const)("%s principal turns refresh stale usage in the background at most every five minutes", async (mode) => {
  const harness = await setup();
  const ready = deferred<void>();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  let reads = 0;
  try {
    await harness.core.configure({ mode });
    for (const engine of engines)
      (harness.adapters[engine] as EngineAdapter).readUsage = async () => {
        reads++;
        await ready.promise;
        return usageReport(engine, 20);
      };
    const shown = [usageReport("codex", 40)];
    harness.core.usageReports = shown;
    await harness.core.send("First turn does not wait for usage");
    expect(reads).toBe(engines.length);
    expect(harness.core.usageLoading).toBe(true);
    expect(harness.core.usageReports).toBe(shown);
    await harness.core.send("Do not duplicate the in-flight refresh");
    expect(reads).toBe(engines.length);
    ready.resolve();
    await harness.core.refreshUsage();
    clock.mockReturnValue(now + 5 * 60 * 1000 - 1);
    await harness.core.send("Still fresh");
    expect(reads).toBe(engines.length);
    clock.mockReturnValue(now + 5 * 60 * 1000);
    await harness.core.send("Now stale");
    expect(reads).toBe(engines.length * 2);
    await harness.core.refreshUsage();
  } finally {
    ready.resolve();
    clock.mockRestore();
    if (harness.core.usageLoading) await harness.core.refreshUsage();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a principal turn joins an in-flight usage-view refresh even when it becomes stale", async () => {
  const harness = await setup();
  const ready = deferred<void>();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const reads = Object.fromEntries(engines.map((engine) => [engine, 0]));
  try {
    for (const engine of engines)
      (harness.adapters[engine] as EngineAdapter).readUsage = async () => {
        reads[engine]++;
        await ready.promise;
        return usageReport(engine, 20);
      };
    const refresh = harness.core.refreshUsage();
    clock.mockReturnValue(now + 5 * 60 * 1000);
    await harness.core.send("Continue while the usage view waits for its readers");
    expect(reads).toEqual(Object.fromEntries(engines.map((engine) => [engine, 1])));
    expect(harness.core.refreshUsage()).toBe(refresh);
    expect(harness.core.usageLoading).toBe(true);
    ready.resolve();
    await refresh;
    expect(reads).toEqual(Object.fromEntries(engines.map((engine) => [engine, 1])));
  } finally {
    ready.resolve();
    clock.mockRestore();
    if (harness.core.usageLoading) await harness.core.refreshUsage();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test.each([
  "manual",
  "pinned",
  "one engine",
  "one actor",
  "no depth",
  "native command",
])("usage is not refreshed automatically for %s", async (reason) => {
  const harness = await setup();
  let reads = 0;
  try {
    for (const engine of engines)
      (harness.adapters[engine] as EngineAdapter).readUsage = async () => {
        reads++;
        return usageReport(engine, 20);
      };
    if (reason === "manual") harness.core.setAutoDelegate(false);
    if (reason === "pinned") harness.core.setDelegation("claude");
    if (reason === "one engine")
      harness.core.engineEnabled = (engine) => engine === "codex";
    if (reason === "one actor") harness.core.setLimits({ maxActors: 1 });
    if (reason === "no depth") harness.core.setLimits({ maxDepth: 0 });
    await harness.core.send("No usage request needed", reason === "native command");
    expect(reads).toBe(0);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("capacity remains advisory for explicit and inherited delegate engines", async () => {
  const harness = await setup();
  try {
    const codex = usageReport("codex", 100);
    const claude = usageReport("claude", 100);
    claude.status = "login-required";
    harness.core.usageReports = [codex, claude];
    expect(harness.core.orchestration()).toContain("capacity: exhausted");
    expect(
      (await harness.core.spawn(harness.core.main.id, { prompt: "inherit" })).engine,
    ).toBe("codex");
    expect(
      (
        await harness.core.spawn(harness.core.main.id, {
          prompt: "explicit",
          engine: "claude",
        })
      ).engine,
    ).toBe("claude");
    harness.core.setDelegation("claude");
    expect(harness.core.orchestration()).toContain("the user prefers claude");
    expect(harness.core.orchestration()).toContain("capacity: needs login");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("reasoning is stored apart from the answer, restarts each turn and never reaches other agents", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    const turn = async (thinking: string[], answer: string) => {
      const sent = harness.core.send(`Pergunta ${answer}`);
      await until(() => !!harness.adapters.codex.sessions[0]?.wait);
      const record = harness.adapters.codex.sessions[0]!;
      for (const text of thinking)
        record.sink.emit({ type: "reasoning", text });
      record.sink.emit({ type: "text", text: answer });
      record.wait!.resolve({ text: answer, status: "completed" });
      await sent;
    };
    await turn(["SEGREDO ", "do raciocínio"], "Primeira");
    await turn(["Outro passo"], "Segunda");
    await until(() =>
      harness.core
        .messages()
        .some((row) => row.role === "reasoning" && row.text === "Outro passo"),
    );
    const rows = harness.core
      .messages()
      .filter((row) => row.role === "reasoning" || row.role === "assistant")
      .map((row) => [row.role, row.text]);
    expect(rows).toEqual([
      ["reasoning", "SEGREDO do raciocínio"],
      ["assistant", "Primeira"],
      ["reasoning", "Outro passo"],
      ["assistant", "Segunda"],
    ]);
    expect(harness.core.context(harness.core.main)).not.toContain("SEGREDO");
    expect(harness.core.context(harness.core.main)).toContain("Primeira");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a turn is stored as an ordered timeline and its tool steps stay out of shared context", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    const sent = harness.core.send("Corrija o login");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    expect(harness.core.main.startedAt).toBeGreaterThan(0);
    native.sink.emit({ type: "reasoning", text: "Ler o login" });
    native.sink.emit({ type: "text", text: "Vou ler." });
    native.sink.emit({
      type: "tool",
      id: "read",
      title: "Read",
      kind: "read",
      target: "SEGREDO_DO_PASSO.ts",
      state: "running",
    });
    native.sink.emit({
      type: "tool",
      id: "read",
      title: "",
      state: "completed",
    });
    native.sink.emit({ type: "text", text: "Pronto, " });
    native.sink.emit({ type: "text", text: "corrigido." });
    native.wait!.resolve({ text: "", status: "completed" });
    await sent;
    const rows = harness.core
      .messages()
      .filter((row) => row.role !== "user")
      .map((row) => [
        row.role,
        row.role === "activity" ? JSON.parse(row.text) : row.text,
      ]);
    expect(rows).toEqual([
      ["reasoning", "Ler o login"],
      ["assistant", "Vou ler."],
      [
        "activity",
        {
          title: "Read",
          kind: "read",
          target: "SEGREDO_DO_PASSO.ts",
          state: "completed",
          durationMs: expect.any(Number),
        },
      ],
      ["assistant", "Pronto, corrigido."],
    ]);
    expect(harness.core.context(harness.core.main)).not.toContain("SEGREDO_DO_PASSO");
    expect(
      harness.store.search(harness.core.conversation.id, "SEGREDO_DO_PASSO"),
    ).toHaveLength(0);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("queued messages keep their draft and files, and send-now interrupts the running turn", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    const first = harness.core.send("Primeira");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    await harness.core.submitMessage("Segunda + referências", {
      draft: "Segunda",
      attachments: [
        { id: "a", kind: "file", name: "a.png", path: "/tmp/a.png" },
      ],
    });
    await harness.core.submitMessage("Terceira");
    const queuedTurns = new Set<object>();
    harness.core.on("change", () => {
      if (harness.core.main.queuedTurn) queuedTurns.add(harness.core.main.queuedTurn);
    });
    expect(harness.core.queuedMessages[0]).toMatchObject({
      text: "Segunda + referências",
      draft: "Segunda",
      attachments: [{ name: "a.png" }],
    });
    harness.adapters.codex.hold = false;
    await harness.core.sendNow(harness.core.queuedMessages[1]!.id);
    await first;
    await until(() => !harness.core.main.busy && !harness.core.queuedMessages.length);
    const prompts = harness.adapters.codex.sessions[0]!.prompts;
    const order = ["Primeira", "Terceira", "Segunda +"].map((text) =>
      prompts.findIndex((prompt) => prompt.includes(text)),
    );
    expect(order).toEqual([0, 1, 2]);
    expect(queuedTurns.size).toBe(1);
    expect(harness.core.main.queuedTurn).toBeUndefined();
    await expect(harness.core.sendNow("gone")).rejects.toThrow("já foi enviada");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("delegate rows never crowd the principal transcript, and stopping a recovered unknown task settles it", async () => {
  const harness = await setup();
  try {
    await harness.core.send("VISIBLE_PRINCIPAL_MESSAGE");
    harness.adapters.claude.hold = true;
    const task = await harness.core.spawn(harness.core.main.id, {
      engine: "claude",
      prompt: "Analyze",
    });
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    for (let index = 0; index < 450; index++)
      harness.store.addMessage(
        harness.core.conversation.id,
        task.id,
        { role: "activity", content: JSON.stringify({ title: `step ${index}`, state: "completed" }), engine: "claude" },
      );
    const shown = harness.core.messages();
    expect(shown.some((m) => m.text === "VISIBLE_PRINCIPAL_MESSAGE")).toBe(
      true,
    );
    expect(shown.some((m) => m.actorId === task.id)).toBe(false);
    await harness.core.interruptTask(task.id);
    harness.store.saveTask({ ...task, id: "stale-task", state: "running" });
    const conversation = harness.core.conversation.id;
    await harness.core.shutdown();
    const store = new Store(join(harness.directory, "state/db"));
    const core = createCoordinator(store, harness.workspace, harness.adapters, { resumeId: conversation });
    try {
      expect(core.tasks.find((t) => t.id === "stale-task")!.state).toBe(
        "unknown",
      );
      await core.interruptTask("stale-task");
      expect(core.tasks.find((t) => t.id === "stale-task")!.state).toBe(
        "cancelled",
      );
    } finally {
      await core.shutdown();
    }
  } finally {
    await harness.cleanup();
  }
});

test("delegated tasks record the session model and effort when omitted and keep explicit ones", async () => {
  const harness = await setup();
  try {
    const baseOpen = harness.adapters.codex.open.bind(harness.adapters.codex);
    harness.adapters.codex.open = async (options, sink) => {
      const session = await baseOpen(options, sink);
      session.capabilities.selectedModel = options.model ?? "gpt-5.5-codex";
      session.capabilities.effort = options.effort ?? "high";
      return session;
    };
    const defaulted = await harness.core.spawn(harness.core.main.id, {
      engine: "codex",
      prompt: "Default settings",
    });
    const explicit = await harness.core.spawn(harness.core.main.id, {
      engine: "codex",
      prompt: "Explicit settings",
      model: "gpt-5.4-mini",
      effort: "low",
    });
    await until(() =>
      [defaulted.id, explicit.id].every(
        (id) => harness.core.tasks.find((t) => t.id === id)?.state === "completed",
      ),
    );
    expect(harness.core.tasks.find((t) => t.id === defaulted.id)).toMatchObject({
      model: "gpt-5.5-codex",
      effort: "high",
    });
    expect(harness.core.tasks.find((t) => t.id === explicit.id)).toMatchObject({
      model: "gpt-5.4-mini",
      effort: "low",
    });
    const persisted = harness.store.tasks(harness.core.conversation.id);
    expect(persisted.find((t) => t.id === defaulted.id)).toMatchObject({
      model: "gpt-5.5-codex",
      effort: "high",
    });
    expect(persisted.find((t) => t.id === explicit.id)).toMatchObject({
      model: "gpt-5.4-mini",
      effort: "low",
    });
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("principal turns checkpoint every distinct repository before edits; Plan and idle access do no snapshot work", async () => {
  const harness = await setup();
  const second = await fixture();
  try {
    const { writeFile, readFile, mkdir } = await import("node:fs/promises");
    const { run } = await import("./helpers");
    const secondRoot = (await loadWorkspace(second.repo)).folders[0]!;
    await mkdir(join(harness.repo, "nested"));
    harness.core.conversation.workspace.folders.push(secondRoot, {
      ...harness.workspace.folders[0]!,
      id: "nested",
      path: join(harness.repo, "nested"),
    });
    expect(await harness.core.listCheckpoints()).toEqual([]);
    expect(await harness.core.listCheckpoints(secondRoot.id)).toEqual([]);
    await harness.core.switch("codex");
    const session = harness.adapters.codex.sessions[0]!;
    const turn = spyOn(session.session, "turn").mockImplementation(async () => {
      const checkpoint = (await harness.core.listCheckpoints())[0]!;
      expect(
        await run(["git", "show", `${checkpoint.ref}:main.txt`], harness.repo),
      ).toBe("first\nsecond\nthird");
      expect(await harness.core.listCheckpoints(secondRoot.id)).toHaveLength(1);
      await writeFile(join(harness.repo, "main.txt"), "principal edit\n");
      return { text: "Edited the fixture", status: "completed" };
    });
    await harness.core.send("Edit both projects");
    turn.mockRestore();
    expect(await harness.core.listCheckpoints()).toHaveLength(1);
    expect(await readFile(join(harness.repo, "main.txt"), "utf8")).toBe(
      "principal edit\n",
    );
    await harness.core.send("Next turn");
    expect(await harness.core.listCheckpoints()).toHaveLength(2);
    await harness.core.switch("codex", { mode: "plan" });
    await harness.core.send("Read only");
    expect(await harness.core.listCheckpoints()).toHaveLength(2);
    await expect(
      harness.core.restoreCheckpoint((await harness.core.listCheckpoints())[0]!.ref),
    ).rejects.toThrow("Plan");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
    await second.cleanup();
  }
});

test("a multi-root principal covers the whole workspace while a delegate stays in its own root", async () => {
  const harness = await setup();
  const second = await fixture();
  try {
    const secondRoot = (await loadWorkspace(second.repo)).folders[0]!;
    harness.core.conversation.workspace.folders.push(secondRoot);
    await harness.core.send("Look around");
    const principal = harness.adapters.codex.sessions[0]!;
    expect(principal.options.instructions).toContain("This session covers the whole workspace");
    expect(principal.options.roots).toEqual([harness.workspace.folders[0]!.path, secondRoot.path]);
    await harness.core.spawn(harness.core.main.id, { prompt: "analyse", engine: "claude" });
    await until(() => harness.adapters.claude.sessions.length > 0);
    expect(harness.adapters.claude.sessions[0]!.options.instructions).not.toContain("This session covers the whole workspace");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
    await second.cleanup();
  }
});

test("queued and automatic Goal turns each checkpoint the state at their own start", async () => {
  const harness = await setup();
  try {
    const { writeFile } = await import("node:fs/promises");
    const { run } = await import("./helpers");
    await harness.core.switch("codex", { mode: "goal" });
    const session = harness.adapters.codex.sessions[0]!;
    let turns = 0;
    const turn = spyOn(session.session, "turn").mockImplementation(async () => {
      turns++;
      const checkpoint = (await harness.core.listCheckpoints())[0]!;
      expect(checkpoint.number).toBe(turns);
      if (turns > 1)
        expect(
          await run(["git", "show", `${checkpoint.ref}:main.txt`], harness.repo),
        ).toBe(`turn ${turns - 1}`);
      await writeFile(join(harness.repo, "main.txt"), `turn ${turns}\n`);
      if (turns === 1) await harness.core.submitMessage("Queued instruction");
      if (turns === 3) harness.core.conversation.goal!.status = "complete";
      return { text: `Completed ${turns}`, status: "completed" };
    });
    await harness.core.send("Finish the goal");
    turn.mockRestore();
    expect(turns).toBe(3);
    expect(await harness.core.listCheckpoints()).toHaveLength(3);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("coordinator checkpoint restore can be undone and refuses to race a principal turn", async () => {
  const harness = await setup();
  try {
    const { writeFile, readFile } = await import("node:fs/promises");
    await harness.core.send("First turn");
    const first = (await harness.core.listCheckpoints())[0]!;
    await writeFile(join(harness.repo, "main.txt"), "later edit\n");
    harness.adapters.codex.hold = true;
    const busy = harness.core.send("Wait");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    await expect(harness.core.restoreCheckpoint(first.ref)).rejects.toThrow(
      "execução",
    );
    await harness.core.stopMain();
    await busy;
    harness.adapters.codex.hold = false;
    const restoring = harness.core.restoreCheckpoint(first.ref);
    await expect(harness.core.send("Do not race restore")).rejects.toThrow(
      "execução",
    );
    const result = await restoring;
    expect(result.status).toBe("applied");
    expect(await readFile(join(harness.repo, "main.txt"), "utf8")).toBe(
      "first\nsecond\nthird\n",
    );
    expect((await harness.core.restoreCheckpoint(result.backup.ref)).status).toBe(
      "applied",
    );
    expect(await readFile(join(harness.repo, "main.txt"), "utf8")).toBe(
      "later edit\n",
    );
    await expect(harness.core.restoreCheckpoint("HEAD")).rejects.toThrow();
    expect(harness.core.main.state).toBe("idle");
    expect(await harness.core.send("After restore")).toBe(true);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("stopping a principal while its checkpoint is prepared never starts a native turn", async () => {
  const harness = await setup();
  try {
    let stopped: Promise<void> | undefined;
    let stopping = false;
    harness.core.on("change", () => {
      if (harness.core.main.state === "running" && !stopping) {
        stopping = true;
        stopped = harness.core.stopMain();
      }
    });
    const sent = await harness.core.send("Stop before editing");
    await stopped;
    expect(sent).toBe(false);
    expect(harness.adapters.codex.sessions[0]!.prompts).toHaveLength(0);
    expect(harness.core.main.state).toBe("idle");
    expect(
      harness.store.operation(`principal:${harness.core.conversation.id}`).status,
    ).toBe("settled");
    expect(await harness.core.listCheckpoints()).toHaveLength(1);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("an interrupted restore retains every backup and fences future turns across restart", async () => {
  const harness = await setup();
  let next: LocalCoordinator | undefined;
  try {
    const { writeFile } = await import("node:fs/promises");
    await harness.core.send("Checkpoint");
    const checkpoint = (await harness.core.listCheckpoints())[0]!;
    await writeFile(join(harness.repo, "main.txt"), "user edit before restore\n");
    await writeFile(join(harness.repo, "later.txt"), "user addition before restore");
    const save = harness.store.saveOperation.bind(harness.store);
    let failed = false;
    const journal = spyOn(harness.store, "saveOperation").mockImplementation(
      (id, data: any) => {
        save(id, data);
        if (
          id.startsWith("restore:") &&
          data.status === "applying" &&
          data.applied.length === 1 &&
          !failed
        ) {
          failed = true;
          throw new Error("Fixture interruption after first write");
        }
      },
    );
    const result = await harness.core.restoreCheckpoint(checkpoint.ref);
    journal.mockRestore();
    expect(result.status).toBe("unknown");
    expect(harness.core.main.state).toBe("unknown");
    const operation = harness.store
      .operations()
      .find((op) => op.checkpoint === checkpoint.ref && op.backup);
    expect(operation.status).toBe("unknown");
    expect(operation.applied).toHaveLength(1);
    const backups = new Map(
      operation.before.map((file: any) => [
        file.path,
        Buffer.from(file.content, "base64").toString(),
      ]),
    );
    expect(backups.get("main.txt")).toBe("user edit before restore\n");
    expect(backups.get("later.txt")).toBe("user addition before restore");
    expect(result.backup.ref).toBe(operation.backup.ref);
    await expect(harness.core.send("Must reconcile first")).rejects.toThrow();
    expect(await harness.core.reconcile()).toContain(checkpoint.ref);
    await harness.core.shutdown();
    next = createCoordinator(
      new Store(join(harness.directory, "state/db")),
      harness.workspace,
      fakeAdapters(),
      { resumeId: harness.core.conversation.id },
    );
    expect(next.main.state).toBe("unknown");
    await expect(next.restoreCheckpoint(result.backup.ref)).rejects.toThrow();
    await next.acknowledgeReconciliation();
    expect((await next.restoreCheckpoint(result.backup.ref)).status).toBe(
      "applied",
    );
    expect(await Bun.file(join(harness.repo, "main.txt")).text()).toBe(
      "user edit before restore\n",
    );
    expect(await Bun.file(join(harness.repo, "later.txt")).text()).toBe(
      "user addition before restore",
    );
  } finally {
    await next?.shutdown();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("cached catalogues upgrade implicit principals, delegates and calls; explicit models and saved choices stay", async () => {
  const harness = await setup();
  const models = ["gpt-5.1", "gpt-5.2", "gpt-6-mini"].map((id, i) => ({ id, name: id, efforts: [], isDefault: i === 0 }));
  const original = harness.adapters.codex.open.bind(harness.adapters.codex);
  harness.adapters.codex.open = async (options, sink) => {
    const session = await original(options, sink);
    session.capabilities.modelOptions = models;
    session.capabilities.selectedModel = options.model || models[0]!.id;
    return session;
  };
  try {
    await harness.core.modelOptions();
    expect(harness.adapters.codex.sessions).toHaveLength(1);
    expect(harness.adapters.codex.sessions[0]!.options.model).toBeUndefined();
    await harness.core.switch("codex");
    expect(harness.adapters.codex.sessions[1]!.options.model).toBe("gpt-5.2");
    const implicit = await harness.core.spawn(harness.core.main.id, { prompt: "Implicit" });
    const explicit = await harness.core.spawn(harness.core.main.id, { prompt: "Explicit", model: "gpt-5.1" });
    await until(() => [implicit, explicit].every((task) => harness.core.tasks.find((t) => t.id === task.id)?.state === "completed"));
    expect(harness.core.tasks.find((t) => t.id === implicit.id)?.model).toBe("gpt-5.2");
    expect(harness.core.tasks.find((t) => t.id === explicit.id)?.model).toBe("gpt-5.1");
    const call = await harness.core.openCall({ engine: "codex" });
    expect(call.session!.capabilities.selectedModel).toBe("gpt-5.2");
    await harness.core.closeCall();
    const automatic = createCoordinator(new Store(harness.store.path), harness.workspace, harness.adapters);
    try {
      await automatic.modelOptions();
      expect(automatic.selectedModel()?.id).toBe("gpt-5.2");
    } finally {
      await automatic.shutdown();
    }
    await harness.core.configure({ model: "gpt-5.1" });
    expect(harness.core.conversation.model).toBe("gpt-5.1");
    const remembered = JSON.parse(harness.store.preference("engine-model-settings:codex")!);
    expect(remembered).toMatchObject({ model: "gpt-5.1", automatic: false });
    await harness.core.switch("codex");
    expect(harness.core.selectedModel()?.id).toBe("gpt-5.1");
    const explicitSaved = createCoordinator(new Store(harness.store.path), harness.workspace, harness.adapters);
    try {
      await explicitSaved.modelOptions();
      expect(explicitSaved.selectedModel()?.id).toBe("gpt-5.1");
    } finally {
      await explicitSaved.shutdown();
    }
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("tool writes and the final flush wait asynchronously for SQLite while preserving event order", async () => {
  const harness = await setup();
  const other = new Database(harness.store.path);
  harness.adapters.codex.hold = true;
  const sending = harness.core.send("Exercise the writer");
  try {
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    native.sink.emit({ type: "text", text: "Before" });
    native.sink.emit({ type: "text", text: " tool" });
    other.exec("BEGIN IMMEDIATE");
    const release = setTimeout(() => other.exec("ROLLBACK"), 50);
    try {
      const clock = spyOn(performance, "now");
      try {
        clock.mockReturnValue(100);
        native.sink.emit({ type: "tool", id: "test", title: "Test", kind: "run", target: "bun test", state: "running", detail: "output" });
        clock.mockReturnValue(110);
        native.sink.emit({ type: "tool", id: "test", title: "", state: "in_progress" });
        clock.mockReturnValue(125);
        native.sink.emit({ type: "tool", id: "test", title: "", state: "completed" });
      } finally {
        clock.mockRestore();
      }
      native.sink.emit({ type: "text", text: "After tool" });
      expect(harness.core.messages().at(-1)?.text).toBe("Before");
      native.wait!.resolve({ text: "", status: "completed" });
      await Bun.sleep(10);
      expect(harness.store.toolEvents(harness.core.conversation.id, harness.core.main.id)).toEqual([]);
      expect(await sending).toBe(true);
      expect(harness.core.messages().slice(-3).map((row) => row.role)).toEqual(["assistant", "activity", "assistant"]);
      expect(parseStep(harness.core.messages().at(-2)!.text)).toMatchObject({ state: "completed", durationMs: 25 });
      expect(harness.core.messages().at(-3)?.text).toBe("Before tool");
      expect(harness.core.messages().at(-1)?.text).toBe("After tool");
      expect(harness.store.toolEvents(harness.core.conversation.id, harness.core.main.id).map(({ state, target }) => [state, target]))
        .toEqual([["running", "bun test"], ["in_progress", "bun test"], ["completed", "bun test"]]);
    } finally {
      clearTimeout(release);
    }
  } finally {
    other.close();
    harness.adapters.codex.sessions[0]?.wait?.resolve({ text: "", status: "cancelled" });
    await sending.catch(() => {});
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
