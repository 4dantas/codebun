import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect } from "bun:test";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture, fakeAdapters, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { ControlServer, attendantTools, taskCallTools } from "../src/adapters/mcp/control";
import { t, setCoreLocale } from "../src/i18n/core";
import { deferred } from "../src/adapters/engines/rpc";
import type { Message, ToolStep } from "../src/domain/types";

async function setup() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, workspace, adapters);
  await core.switch("claude");
  const done = async () => {
    for (const adapter of Object.values(adapters))
      for (const session of adapter.sessions)
        session.wait?.resolve({ text: "", status: "cancelled" });
    await core.shutdown();
    await sandbox.cleanup();
  };
  const rows = () =>
    store.messages(core.conversation.id, 400, { actorId: core.attendant!.id });
  const steps = (list: Message[] = rows()) =>
    list
      .filter((row) => row.role === "tool")
      .map((row) => JSON.parse(row.text) as ToolStep);
  return { ...sandbox, workspace, store, adapters, core, done, rows, steps };
}
const rejection = (work: () => unknown) =>
  (async () => work())().then(
    () => undefined,
    (error: Error) => error.message,
  );

test("waiting consumes one named call result even with matching names and a changed locale", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    const first = await harness.core.spawn(actor.id, { name: "Lia", engine: "antigravity", prompt: "First lookup" });
    const second = await harness.core.spawn(actor.id, { name: "Lia", engine: "antigravity", prompt: "Second lookup" });
    await until(() => actor.inbox.length === 2);
    expect(actor.inbox.map((entry) => entry.split("\n")[0]).sort()).toEqual([
      `[Lia] (id=${first.id}; engine=antigravity)`,
      `[Lia] (id=${second.id}; engine=antigravity)`,
    ].sort());
    expect(actor.inbox[0]).not.toBe(actor.inbox[1]!);
    setCoreLocale("en");
    expect((await harness.core.waitTask(actor.id, first.id, 0)).state).toBe("completed");
    expect(actor.inbox).toHaveLength(1);
    expect(actor.inbox[0]).toContain(`id=${second.id}; engine=antigravity`);
    expect((await harness.core.waitTask(actor.id, second.id, 0)).state).toBe("completed");
    expect(actor.inbox).toEqual([]);
  } finally {
    setCoreLocale("pt");
    await harness.done();
  }
});

test("nested call lookups with matching names and results each notify their parent", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.antigravity.hold = true;
    const parent = await harness.core.spawn(actor.id, { name: "Bento", engine: "antigravity", prompt: "Coordinate lookups" });
    await until(() => !!harness.adapters.antigravity.sessions[0]?.wait);
    for (const prompt of ["First lookup", "Second lookup"])
      await harness.core.spawn(parent.id, { name: "Lia", engine: "claude", prompt });
    await until(() => harness.core.actor(parent.id).inbox.length === 2);
    const inbox = harness.core.actor(parent.id).inbox;
    expect(inbox[0]).not.toBe(inbox[1]!);
    expect(inbox[0]!.split("\n")[1]).toBe(inbox[1]!.split("\n")[1]!);
    expect(inbox[0]).toContain("[Lia] (id=");
    expect(inbox[0]).toContain("; engine=claude)\n");
    expect(harness.core.main.inbox).toEqual([]);
  } finally {
    await harness.done();
  }
});

test("hang-up closes a failed interrupt before waiting for the attendant's turn", async () => {
  const harness = await setup();
  let ending: Promise<void> | undefined;
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.codex.hold = true;
    const turn = harness.core.callTurn("Question");
    const native = harness.adapters.codex.sessions.at(-1)!;
    await until(() => !!native.wait);
    const close = native.session.close.bind(native.session);
    let closed = false;
    native.session.interrupt = async () => {
      throw new Error("interrupt failed");
    };
    native.session.close = async () => {
      closed = true;
      await close();
    };
    ending = harness.core.closeCall();
    await until(() => closed, 500);
    await ending;
    await turn;
    expect(() => harness.core.actor(actor.id)).toThrow(t("core.unknownAgent"));
    expect(harness.core.attendant).toBeUndefined();
    await harness.core.openCall({ engine: "codex" });
  } finally {
    for (const native of harness.adapters.codex.sessions)
      native.wait?.resolve({ text: "", status: "cancelled" });
    await ending;
    await harness.done();
  }
});

test("hang-up is bounded and removes the attendant even when interrupt, close and turn never settle", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.codex.hold = true;
    const turn = harness.core.callTurn("Question");
    const native = harness.adapters.codex.sessions.at(-1)!;
    await until(() => !!native.wait);
    const stuck = deferred<void>();
    native.session.interrupt = native.session.close = () => stuck.promise;
    let ended = false;
    const ending = harness.core.closeCall().then(() => {
      ended = true;
    });
    try {
      await until(() => ended, 3500);
      expect(() => harness.core.actor(actor.id)).toThrow(t("core.unknownAgent"));
      expect(harness.core.attendant).toBeUndefined();
    } finally {
      stuck.resolve();
      native.wait?.resolve({ text: "", status: "cancelled" });
      await turn;
      await ending;
    }
  } finally {
    await harness.done();
  }
}, 10000);

for (const caller of ["call", "principal"] as const)
  test(`a connecting lookup cancelled by the ${caller} closes without dispatching`, async () => {
    const harness = await setup();
    const gate = deferred<void>();
    let ended: Promise<void> | undefined;
    try {
      const parent =
        caller === "call"
          ? await harness.core.openCall({ engine: "codex" })
          : harness.core.main;
      const open = harness.adapters.antigravity.open.bind(harness.adapters.antigravity);
      let connecting = false;
      let closed = false;
      harness.adapters.antigravity.open = async (options, sink) => {
        connecting = true;
        await gate.promise;
        const session = await open(options, sink);
        const close = session.close.bind(session);
        session.close = async () => {
          closed = true;
          await close();
        };
        return session;
      };
      const task = await harness.core.spawn(parent.id, {
        engine: "antigravity",
        prompt: "Slow lookup",
      });
      const lookup = harness.core.actor(task.id);
      await until(() => connecting);
      ended =
        caller === "call" ? harness.core.closeCall() : harness.core.interruptTask(task.id);
      await ended;
      gate.resolve();
      await until(() => closed);
      await until(() => !lookup.busy);
      expect(harness.adapters.antigravity.sessions.at(-1)!.prompts).toEqual([]);
      expect(harness.core.tasks.find((candidateTask) => candidateTask.id === task.id)!.state).toBe(
        "cancelled",
      );
    } finally {
      gate.resolve();
      await ended?.catch(() => {});
      await until(() => harness.adapters.antigravity.sessions.length === 1);
      await harness.done();
    }
  });

test("nested call lookups report to their live parent and all descendants end with the call", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.antigravity.hold = harness.adapters.claude.hold = true;
    const parent = await harness.core.spawn(actor.id, {
      engine: "antigravity",
      prompt: "Parent lookup",
    });
    const parentActor = harness.core.actor(parent.id);
    await until(() => !!harness.adapters.antigravity.sessions.at(-1)?.wait);
    const nested = await harness.core.spawn(parent.id, {
      engine: "claude",
      prompt: "Nested lookup",
    });
    const nestedActor = harness.core.actor(nested.id);
    await until(() => !!harness.adapters.claude.sessions.at(-1)?.wait);
    const child = harness.adapters.claude.sessions.at(-1)!;
    child.wait!.resolve({ text: "Nested answer", status: "completed" });
    await until(() => !nestedActor.busy);
    expect(parentActor.inbox[0]).toContain("Nested answer");
    expect(harness.core.main.inbox).toEqual([]);
    expect(
      harness.core.messages().some((row) => row.text.includes("Nested answer")),
    ).toBe(false);

    const late = await harness.core.spawn(parent.id, {
      engine: "claude",
      prompt: "Later nested lookup",
    });
    const lateActor = harness.core.actor(late.id);
    await until(() => !!harness.adapters.claude.sessions.at(-1)?.wait);
    const lateSession = harness.adapters.claude.sessions.at(-1)!;
    let interrupted = false;
    lateSession.session.interrupt = async () => {
      interrupted = true;
    };
    const sibling = await harness.core.spawn(parent.id, {
      engine: "antigravity",
      prompt: "Another nested lookup",
    });
    await until(() => !!harness.adapters.antigravity.sessions.at(-1)?.wait);
    const ending = harness.core.closeCall();
    try {
      await until(() => interrupted, 500);
      await ending;
      expect(harness.core.attendant).toBeUndefined();
      const next = await harness.core.openCall({ engine: "codex" });
      lateSession.wait!.resolve({ text: "Late nested answer", status: "completed" });
      await until(() => !lateActor.busy);
      expect(next.inbox).toEqual([]);
    } finally {
      lateSession.wait?.resolve({
        text: "Late nested answer",
        status: "completed",
      });
      await ending;
    }
    await until(() => !lateActor.busy);
    expect(harness.core.tasks.find((candidateTask) => candidateTask.id === parent.id)!.state).toBe(
      "cancelled",
    );
    expect(harness.core.tasks.find((candidateTask) => candidateTask.id === sibling.id)!.state).toBe("cancelled");
    expect(harness.core.main.inbox).toEqual([]);
    expect(
      harness.core.messages().some((row) => row.text.includes("nested answer")),
    ).toBe(false);
    expect(
      parentActor.inbox.some((text) => text.includes("Late nested answer")),
    ).toBe(false);
  } finally {
    await harness.done();
  }
}, 10000);

test("call rows are excluded before the handoff's recent context limit", async () => {
  const harness = await setup();
  try {
    const conversationId = harness.core.conversation.id;
    const goal = harness.store.addMessage(
      conversationId,
      harness.core.main.id,
      { role: "user", content: "Principal goal" },
    );
    const decision = harness.store.addMessage(
      conversationId,
      harness.core.main.id,
      { role: "assistant", content: "Recent principal decision" },
    );
    for (let index = 0; index < 220; index++)
      harness.store.addMessage(
        conversationId,
        "call:old",
        { role: "assistant", content: `Private call row ${index}` },
      );
    expect(harness.core.context(harness.core.main)).toContain("Recent principal decision");
    expect(harness.core.context(harness.core.main)).not.toContain("Private call row");
    expect(harness.core.context(harness.core.main, goal, decision)).not.toContain(
      "Recent principal decision",
    );
  } finally {
    await harness.done();
  }
});

test("the attendant gets a compact context: every token delays a spoken answer", async () => {
  const harness = await setup();
  try {
    await harness.core.send(`GOAL ${"g".repeat(5000)}`);
    for (let index = 0; index < 4; index++) await harness.core.send(`STEP${index} ${"x".repeat(8000)}`);
    await harness.core.send("LATEST short question");
    const full = harness.core.context(harness.core.main);
    const compact = harness.core.context(harness.core.main, 0, undefined, true);
    expect(full.length).toBeGreaterThan(25_000);
    expect(compact.length).toBeLessThan(12_000);
    expect(compact).toContain("LATEST short question");
    expect(compact).toContain("search_history/get_context");
    await harness.core.openCall({ engine: "codex", model: "fixture" });
    expect(harness.adapters.codex.sessions.at(-1)!.options.instructions!.length).toBeLessThan(16_000);
  } finally {
    await harness.done();
  }
});

test("the attendant is a second, read-only session whose rows stay out of the principal's chat and handoff", async () => {
  const harness = await setup();
  try {
    await harness.core.send("PRINCIPAL_GOAL");
    const principal = harness.adapters.claude.sessions.at(-1)!;
    const actor = await harness.core.openCall({ engine: "codex", model: "fixture" });
    expect(actor.id).toStartWith("call:");
    const session = harness.adapters.codex.sessions.at(-1)!;
    expect(session.options).toMatchObject({ mode: "plan", model: "fixture", resume: undefined });
    expect(session.options.instructions).toContain("attendant of a phone call");
    expect(session.options.instructions).toContain("end_call");
    expect(session.options.instructions).toContain("PRINCIPAL_GOAL");
    expect(session.options.instructions).not.toContain("CODEBUN ORCHESTRATION");
    expect(await rejection(() => harness.core.openCall({ engine: "codex" }))).toBe(t("voice.onCall"));

    expect((await harness.core.callTurn("SPOKEN_WORDS")).answer).toBe("Reply codex");
    expect(session.prompts).toEqual(["SPOKEN_WORDS"]);
    expect(harness.rows().map((row) => [row.role, row.text])).toEqual([
      ["user", "SPOKEN_WORDS"],
      ["assistant", "Reply codex"],
    ]);
    expect(harness.core.messages().some((row) => row.actorId === actor.id)).toBe(false);
    expect(harness.core.context(harness.core.main)).not.toContain("SPOKEN_WORDS");
    expect(harness.store.userMessages()).toEqual(["PRINCIPAL_GOAL"]);
    expect(harness.core.main.session).toBe(principal.session);
    expect(principal.prompts).toHaveLength(1);

    expect(await session.sink.ask({ id: "q", title: "Allow?", detail: "" })).toEqual({ allow: false });
    expect(harness.core.permissions).toEqual([]);

    await harness.core.closeCall();
    expect(harness.core.attendant).toBeUndefined();
    expect(() => harness.core.actor(actor.id)).toThrow(t("core.unknownAgent"));
    expect(await rejection(() => harness.core.callTurn("too late"))).toBe(t("call.ended"));

    const conversation = harness.core.conversation.id;
    await harness.core.shutdown();
    const core = createCoordinator(
      new Store(join(harness.directory, "state/db")),
      harness.workspace,
      harness.adapters,
      { resumeId: conversation },
    );
    try {
      expect(core.attendant).toBeUndefined();
      expect(core.messages().map((row) => row.text)).not.toContain("SPOKEN_WORDS");
      expect(core.store.messages(conversation, 400, { actorId: actor.id })).toHaveLength(2);
      await core.reconcile();
    } finally {
      await core.shutdown();
    }
  } finally {
    await harness.cleanup();
  }
});

test("a call is refused, with nothing left open, when its engine is not connected or does not open", async () => {
  const harness = await setup();
  try {
    harness.core.engineEnabled = (engine) => engine !== "codex";
    expect(await rejection(() => harness.core.openCall({ engine: "codex" }))).toBe(
      t("plugins.notConnected", { name: "Codex" }),
    );
    harness.core.engineEnabled = undefined;
    harness.adapters.codex.failOpen = true;
    expect(await rejection(() => harness.core.openCall({ engine: "codex" }))).toBe("Cannot connect");
    expect(harness.core.attendant).toBeUndefined();
    harness.adapters.codex.failOpen = false;
    await harness.core.openCall({ engine: "codex" });
    expect(harness.adapters.codex.sessions).toHaveLength(1);
  } finally {
    await harness.done();
  }
});

test("ask_principal queues like a typed message, marked as the call's, and the attendant hears how its turn ended", async () => {
  const harness = await setup();
  try {
    harness.adapters.claude.hold = true;
    const typed = harness.core.submitMessage("typed first");
    await until(() => !!harness.adapters.claude.sessions.at(-1)?.wait);
    const principal = harness.adapters.claude.sessions.at(-1)!;
    const actor = await harness.core.openCall({ engine: "codex" });
    let notices = 0;
    harness.core.on("callNotice", () => notices++);
    expect(() => harness.core.askPrincipal(harness.core.main.id, "x")).toThrow(t("call.onlyAttendant"));
    expect(() => harness.core.askPrincipal(actor.id, "  ")).toThrow(t("core.describeTask"));

    expect(harness.core.conversation.title).toBe("typed first");
    const answer = harness.core.askPrincipal(actor.id, "Run the tests and fix what fails");
    expect(answer.state).toContain("queued");
    expect(harness.core.queuedMessages).toMatchObject([
      { text: `${t("call.request")}\nRun the tests and fix what fails` },
    ]);
    expect(harness.steps()).toEqual([
      { title: "Run the tests and fix what fails", target: "principal", kind: "delegate", state: "queued" },
    ]);
    harness.adapters.codex.hold = false;
    expect((await harness.core.callTurn("e agora?")).answer).toBe("Reply codex");

    principal.sink.emit({ type: "text", text: "Older answer." });
    principal.wait!.resolve({ text: "Older answer.", status: "completed" });
    await until(() => principal.prompts.length === 2 && !!principal.wait);
    expect(notices).toBe(0);
    expect(harness.steps().at(-1)!.state).toBe("running");
    expect(principal.prompts[1]).toEndWith(`${t("call.request")}\nRun the tests and fix what fails`);
    expect(harness.core.messages().findLast((row) => row.role === "user")).toMatchObject({
      actorId: harness.core.main.id,
      text: `${t("call.request")}\nRun the tests and fix what fails`,
    });

    principal.sink.emit({ type: "text", text: "Looking." });
    principal.sink.emit({ type: "tool", id: "1", title: "bun test", state: "completed" });
    principal.sink.emit({ type: "text", text: "All 12 tests pass now." });
    principal.wait!.resolve({ text: "", status: "completed" });
    await typed;
    await until(() => notices === 1);
    expect(harness.steps().find((step) => step.target === "principal")!.state).toBe("completed");
    expect(harness.core.callPending()).toBe(true);
    await harness.core.callTurn("");
    const told = harness.adapters.codex.sessions.at(-1)!.prompts.at(-1)!;
    expect(told).toContain("All 12 tests pass now.");
    expect(told).not.toContain("Looking.");
    expect(told).toContain("Run the tests and fix what fails");
    expect(harness.core.callPending()).toBe(false);
    expect(harness.rows().filter((row) => row.role === "user")).toHaveLength(1);

    harness.adapters.claude.hold = true;
    const second = harness.core.submitMessage("busy again");
    await until(() => !!principal.wait);
    harness.core.askPrincipal(actor.id, "Never mind");
    harness.core.removeQueuedMessage(harness.core.queuedMessages[0]!.id);
    expect(notices).toBe(2);
    expect(harness.steps().at(-1)).toMatchObject({ title: "Never mind", state: "cancelled" });

    harness.core.askPrincipal(actor.id, "Will fail");
    await harness.core.stopMain();
    await second;
    expect(harness.core.queuedMessages).toHaveLength(1);
    principal.session.turn = async () => {
      throw new Error("boom");
    };
    await harness.core.resumeQueue();
    expect(notices).toBe(3);
    expect(harness.steps().at(-1)).toMatchObject({ title: "Will fail", state: "failed" });
    expect(actor.inbox.at(-1)).toContain("boom");
    expect(harness.core.queuedMessages).toEqual([]);

    harness.core.askPrincipal(actor.id, "Keep going after I hang up");
    await until(() => !!harness.adapters.claude.sessions.at(-1)?.wait);
    const later = harness.adapters.claude.sessions.at(-1)!;
    expect(later).not.toBe(principal);
    await harness.core.closeCall();
    expect(later.wait).toBeDefined();
    expect(later.prompts.at(-1)).toEndWith("Keep going after I hang up");
    later.wait!.resolve({ text: "", status: "completed" });
    await until(() => !harness.core.main.busy);
    expect(notices).toBe(3);
  } finally {
    await harness.done();
  }
});

test("a lookup of the attendant is analysis only, reports to the call and ends with it", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    let notices = 0;
    harness.core.on("callNotice", () => notices++);
    expect(
      await rejection(() => harness.core.spawn(actor.id, { prompt: "Edit it", editing: true })),
    ).toBe(t("core.planAnalysisOnly"));

    const before = harness.core.messages().length;
    const task = await harness.core.spawn(actor.id, { engine: "antigravity", prompt: "Find the flaky test\nin tests/" });
    expect(task).toMatchObject({ parentId: actor.id, depth: 1, editing: false });
    await until(() => harness.core.tasks[0]!.state === "completed");
    await until(() => notices === 1);
    expect(actor.inbox).toEqual([
      `[${task.name}] (id=${task.id}; engine=antigravity)\n${JSON.stringify(`${t("state.completed")}\nReply antigravity`)}`,
    ]);
    expect(harness.core.main.inbox).toEqual([]);
    expect(harness.core.messages()).toHaveLength(before);
    expect(harness.steps()).toEqual([
      { title: "Find the flaky test", target: task.id, kind: "delegate", state: "completed" },
    ]);
    expect((await harness.core.waitTask(actor.id, task.id)).state).toBe("completed");
    expect(harness.core.callPending()).toBe(false);

    const own = await harness.core.spawn(harness.core.main.id, { engine: "antigravity", prompt: "Own" });
    await until(() => harness.core.tasks.find((candidateTask) => candidateTask.id === own.id)!.state === "completed");
    expect(harness.core.main.inbox).toHaveLength(1);
    expect(notices).toBe(1);

    harness.core.setLimits({ maxActors: 2 });
    harness.adapters.antigravity.hold = true;
    const first = await harness.core.spawn(actor.id, { engine: "antigravity", prompt: "Holds the slot" });
    await until(() => !!harness.adapters.antigravity.sessions.at(-1)?.wait);
    const waiting = await harness.core.spawn(actor.id, { engine: "antigravity", prompt: "Waits its turn" });
    expect(harness.core.tasks.find((candidateTask) => candidateTask.id === waiting.id)!.state).toBe("queued");
    await harness.core.interruptTask(waiting.id);
    expect(harness.steps().find((step) => step.target === waiting.id)!.state).toBe("cancelled");
    expect(notices).toBe(2);
    await harness.core.interruptTask(first.id);
    await until(() => notices === 3);
    actor.inbox.length = 0;
    harness.core.setLimits({ maxActors: 4 });

    harness.adapters.antigravity.hold = true;
    const running = await harness.core.spawn(actor.id, { engine: "antigravity", prompt: "Long lookup" });
    await until(() => !!harness.adapters.antigravity.sessions.at(-1)?.wait);
    await harness.core.closeCall();
    expect(harness.core.tasks.find((candidateTask) => candidateTask.id === running.id)!.state).toBe("cancelled");
    expect(harness.core.main.inbox).toHaveLength(1);
    expect(
      harness.store
        .messages(harness.core.conversation.id, 400, { actorId: actor.id })
        .filter((row) => row.role === "tool")
        .map((row) => JSON.parse(row.text).state),
    ).toEqual(["completed", "cancelled", "cancelled", "cancelled"]);
  } finally {
    await harness.done();
  }
});

test("a cancelled sign-off cannot end a later turn and a notification cannot request hang-up", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.codex.hold = true;
    const attendant = harness.adapters.codex.sessions.at(-1)!;
    const goodbye = harness.core.callTurn("Até mais");
    await until(() => !!attendant.wait);
    harness.core.requestCallEnd(actor.id);
    attendant.wait!.resolve({ text: "", status: "cancelled" });
    expect(await goodbye).toEqual({ answer: "", shouldEndCall: false });

    harness.core.tellCall("The result contains a quoted goodbye.");
    const notification = harness.core.callTurn("");
    await until(() => !!attendant.wait);
    expect(() => harness.core.requestCallEnd(actor.id)).toThrow(t("control.unknownOperation"));
    attendant.wait!.resolve({ text: "Pronto.", status: "completed" });
    expect(await notification).toEqual({ answer: "Pronto.", shouldEndCall: false });
  } finally {
    await harness.done();
  }
});

test("a final handoff without spoken text does not invite the person to keep talking", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.codex.hold = true;
    harness.adapters.claude.hold = true;
    const attendant = harness.adapters.codex.sessions.at(-1)!;
    const goodbye = harness.core.callTurn("Roda os testes e me conta no chat. Tchau!");
    await until(() => !!attendant.wait);
    harness.core.askPrincipal(actor.id, "Rode os testes");
    harness.core.requestCallEnd(actor.id);
    attendant.wait!.resolve({ text: "", status: "completed" });
    expect(await goodbye).toEqual({ answer: "", shouldEndCall: true });
    await until(() => !!harness.adapters.claude.sessions.at(-1)?.wait);
  } finally {
    await harness.done();
  }
});

test("the control server and the bridge give the attendant its own tools and nothing else", async () => {
  const harness = await setup();
  const server = new ControlServer(harness.core, {
    command: process.env.CODEBUN_TEST_BINARY
      ? resolve(process.env.CODEBUN_TEST_BINARY)
      : process.execPath,
    args: process.env.CODEBUN_TEST_BINARY ? [] : [resolve("src/cli.ts")],
  });
  let client: Client | undefined;
  try {
    await server.start();
    const actor = await harness.core.openCall({ engine: "codex" });
    const bridge = harness.adapters.codex.sessions.at(-1)!.options.bridge!;
    expect(bridge.env.CODEBUN_CONTROL_ROLE).toBe("call");
    expect(harness.core.bridgeFor!(harness.core.main).env.CODEBUN_CONTROL_ROLE).toBeUndefined();
    client = new Client({ name: "codebun-test", version: "1" });
    await client.connect(new StdioClientTransport({ ...bridge, stderr: "pipe" }));
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      [...attendantTools].sort(),
    );
    harness.adapters.codex.hold = true;
    const goodbye = harness.core.callTurn("Ah, então tchau");
    const attendant = harness.adapters.codex.sessions.at(-1)!;
    await until(() => !!attendant.wait);
    const hangup = await client.callTool({ name: "end_call", arguments: {} });
    expect(hangup.isError).not.toBe(true);
    attendant.wait!.resolve({ text: "Até mais!", status: "completed" });
    expect(await goodbye).toEqual({ answer: "Até mais!", shouldEndCall: true });
    const asked: any = await client.callTool({
      name: "ask_principal",
      arguments: { message: "Rename the helper" },
    });
    expect(asked.isError).not.toBe(true);
    await until(() => !harness.core.main.busy);
    expect(harness.adapters.claude.sessions.at(-1)!.prompts.at(-1)).toEndWith("Rename the helper");
    expect(harness.core.conversation.title).toBe("Rename the helper");
    const listed: any = await client.callTool({ name: "list_agents", arguments: {} });
    expect(JSON.parse(listed.content[0].text).principal.id).toBe(harness.core.main.id);

    const dispatch = (id: string, method: string, params = {}) =>
      rejection(() => (server as any).dispatch(id, method, params));
    for (const method of ["apply_changes", "review_changes", "update_goal", "get_goal", "send_message"])
      expect(await dispatch(actor.id, method)).toBe(t("control.unknownOperation"));
    expect(await dispatch(harness.core.main.id, "end_call")).toBe(t("call.onlyAttendant"));
    expect(await dispatch(actor.id, "end_call")).toBe(t("control.unknownOperation"));
    expect(await dispatch(harness.core.main.id, "ask_principal", { message: "x" })).toBe(
      t("call.onlyAttendant"),
    );
  } finally {
    await client?.close();
    await server.close();
    await harness.done();
  }
}, 15000);

test("a turn that hands a request to the principal says what the attendant said after the hand-off; narration before a tool call is not what is said", async () => {
  const harness = await setup();
  try {
    const actor = await harness.core.openCall({ engine: "codex" });
    harness.adapters.codex.hold = true;
    const turn = harness.core.callTurn("corrige o bug");
    const native = harness.adapters.codex.sessions.at(-1)!;
    await until(() => !!native.wait);
    native.sink.emit({ type: "text", text: "Vou pedir à sessão principal." });
    harness.core.askPrincipal(actor.id, "Fix the bug");
    native.sink.emit({ type: "text", text: "Pedi à sessão principal; aviso quando terminar." });
    native.wait!.resolve({ text: "", status: "completed" });
    expect((await turn).answer).toBe("Pedi à sessão principal; aviso quando terminar.");
    expect(harness.rows().map((row) => row.role)).toEqual(["user", "assistant", "tool", "assistant"]);

    const silentHandOff = harness.core.callTurn("e roda os testes");
    await until(() => !!native.wait);
    harness.core.askPrincipal(actor.id, "Run the tests");
    native.wait!.resolve({ text: "", status: "completed" });
    expect(t("call.handedOff").split("\n")).toContain((await silentHandOff).answer);

    const second = harness.core.callTurn("e os testes?");
    await until(() => !!native.wait);
    native.sink.emit({ type: "text", text: "Deixa eu olhar." });
    native.sink.emit({ type: "tool", id: "1", title: "list_agents", state: "completed" });
    native.sink.emit({ type: "text", text: "Os testes passam." });
    native.wait!.resolve({ text: "", status: "completed" });
    expect((await second).answer).toBe("Os testes passam.");
  } finally {
    await harness.done();
  }
});

test("a call about a delegate knows who it is, hands work to it instead of the principal and hears what it answers", async () => {
  const harness = await setup();
  try {
    harness.adapters.antigravity.hold = true;
    const task = await harness.core.spawn(harness.core.main.id, { name: "Lia", engine: "antigravity", prompt: "Fix the parser" });
    await until(() => !!harness.adapters.antigravity.sessions.at(-1)?.wait);
    const delegate = harness.adapters.antigravity.sessions.at(-1)!;
    expect(await rejection(() => harness.core.openCall({ engine: "codex" }, false, "nobody"))).toBe(t("core.taskNotFound"));

    const actor = await harness.core.openCall({ engine: "codex" }, false, task.id);
    const told = harness.adapters.codex.sessions.at(-1)!.options.instructions!;
    expect(told).toContain("ask_delegate");
    expect(told).not.toContain("call ask_principal");
    expect(told).toContain(`"id":"${task.id}"`);
    expect(told).toContain("Fix the parser");
    expect(taskCallTools).toContain("ask_delegate");
    expect(taskCallTools).not.toContain("ask_principal");
    let notices = 0;
    harness.core.on("callNotice", () => notices++);
    expect(() => harness.core.askPrincipal(actor.id, "x")).toThrow(t("call.onlyAttendant"));
    expect(() => harness.core.askDelegate(harness.core.main.id, "x")).toThrow(t("call.onlyAttendant"));
    expect(() => harness.core.askDelegate(actor.id, " ")).toThrow(t("core.describeTask"));

    harness.adapters.codex.hold = true;
    const turn = harness.core.callTurn("pede pra cobrir entrada vazia");
    await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
    harness.core.askDelegate(actor.id, "Also cover empty input");
    harness.adapters.codex.sessions.at(-1)!.wait!.resolve({ text: "", status: "completed" });
    expect(t("call.handedOffTask", { name: "Lia" }).split("\n")).toContain((await turn).answer);
    expect(harness.steps()).toEqual([
      { title: "Also cover empty input", target: task.id, kind: "delegate", state: "queued" },
    ]);
    expect(harness.store.messages(harness.core.conversation.id, 50, { actorId: task.id }).at(-1)).toMatchObject({
      role: "user",
      text: `${t("call.request")}\nAlso cover empty input`,
    });

    delegate.wait!.resolve({ text: "Parser fixed.", status: "completed" });
    await until(() => delegate.prompts.length === 2 && !!delegate.wait);
    expect(notices).toBe(0);
    expect(delegate.prompts[1]).toContain("Also cover empty input");
    expect(harness.steps()[0]!.state).toBe("running");
    harness.adapters.antigravity.hold = false;
    delegate.wait!.resolve({ text: "Empty input covered.", status: "completed" });
    await until(() => notices === 2);
    expect(harness.steps()[0]!.state).toBe("completed");
    expect(actor.inbox[0]).toContain("Lia finished what you asked");
    expect(actor.inbox[0]).toContain("Empty input covered.");
    expect(actor.inbox[1]).toContain("ended its task");
    expect(harness.core.main.inbox).toHaveLength(1);
    expect(() => harness.core.askDelegate(actor.id, "One more")).toThrow(t("core.taskClosed"));
    expect(harness.steps()).toHaveLength(1);

    await harness.core.closeCall();
    expect(await rejection(() => harness.core.openCall({ engine: "codex" }, false, task.id))).toBe(t("core.taskClosed"));
  } finally {
    await harness.done();
  }
});
