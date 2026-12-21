import { describe, expect, test } from "bun:test";
import { analyzeSession, longWaitMs, type SessionData } from "../src/adapters/insights/analyze";
import { parseReading, readingPrompt } from "../src/adapters/insights/reading";
import type { Conversation, Message, Task } from "../src/domain/types";

const base = Date.parse("2026-11-18T10:00:00Z");
const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
let next = 1;
const row = (minutes: number, role: Message["role"], text: string, actorId = "principal:r"): Message => ({
  id: next++, conversationId: "c1", actorId, role, text, recordedAt: at(minutes),
});
const step = (minutes: number, title: string, kind: string, target: string, state: string) =>
  row(minutes, "activity", JSON.stringify({ title, kind, target, state }));

const conversation = { id: "c1", title: "Totals", engine: "claude", workspace: { id: "w", name: "w", folders: [], activeRootId: "r" } } as unknown as Conversation;
const task = (over: Partial<Task>): Task =>
  ({ id: "t1", name: "Ana", conversationId: "c1", parentId: "principal:r", engine: "codex", rootId: "r", prompt: "p", depth: 1, state: "completed", editing: true, generation: 1, createdAt: at(10), updatedAt: at(14), startedAt: at(10), completedAt: at(14), ...over }) as Task;

function session(): SessionData {
  next = 1;
  return {
    conversation,
    tasks: [task({ result: "Rounded lines.\nMore." }), task({ id: "t2", name: "Bia", engine: "claude", state: "cancelled", updatedAt: at(20) })],
    events: [
      { id: 1, conversationId: "c1", actorId: "principal:r", kind: "permission", at: at(6), data: { version: 2, id: "q1", phase: "asked", engine: "claude", projectId: "r", isQuestion: false } },
      { id: 2, conversationId: "c1", actorId: "principal:r", kind: "permission", at: at(9), data: { version: 2, id: "q1", phase: "answered", engine: "claude", projectId: "r", isQuestion: false, allow: true } },
    ],
    messages: [
      row(0, "user", "Fix the total with coupon and shipping"),
      row(1, "reasoning", "thinking"),
      step(2, "Read", "read", "totals.ts", "completed"),
      step(3, "Edit", "edit", "totals.ts", "failed"),
      step(4, "Edit", "edit", "totals.ts", "failed"),
      step(5, "Bash", "run", "bun test totals", "failed"),
      step(6, "Bash", "run", "bun test totals", "failed"),
      step(10, "spawn_agent", "delegate", "Ana", "completed"),
      row(10.5, "user", "do the work", "t1"),
      row(11, "assistant", "delegate row", "t1"),
      step(14, "Bash", "run", "bun test totals", "completed"),
      row(15, "assistant", "Done."),
      row(60, "user", "thanks"),
    ],
  };
}

describe("analyzeSession", () => {
  const report = analyzeSession(session());

  test("timeline: phases in order, delegates' rows left out, wait for the person after the answer", () => {
    expect(report.timeline.map((s) => s.phase)).toEqual(["planning", "editing", "running", "waiting", "running", "delegating", "running", "waiting"]);
    const total = report.timeline.reduce((sum, s) => sum + s.durationMs, 0);
    expect(total).toBe(60 * 60_000);
    expect(report.timeline.at(-1)!.durationMs).toBe(45 * 60_000);
  });

  test("a permission asked and answered is waiting even inside a turn", () => {
    const waits = report.timeline.filter((s) => s.phase === "waiting" && s.durationMs === 3 * 60_000);
    expect(waits).toHaveLength(1);
    expect(waits[0]!.start).toBe(at(6));
  });

  test("numbers: turns, durations and delegates with their outcome", () => {
    expect(report.numbers.turns).toBe(2);
    expect(report.numbers.durationMs).toBe(60 * 60_000);
    expect(report.numbers.activeMs).toBe(60 * 60_000 - 48 * 60_000);
    const [ana, bia] = report.numbers.delegates;
    expect(ana).toMatchObject({ name: "Ana", state: "completed", durationMs: 4 * 60_000, outcome: "Rounded lines." });
    expect(bia!.state).toBe("cancelled");
  });

  test("delegates of two agents are compared side by side", () => {
    expect(report.numbers.comparison?.map((c) => [c.engine, c.tasks, c.completed])).toEqual([["codex", 1, 1], ["claude", 1, 0]]);
    const one = analyzeSession({ ...session(), tasks: [task({})] });
    expect(one.numbers.comparison).toBeUndefined();
  });

  test("problems: repeated error, test that came back, cancelled task, each with a source", () => {
    const kinds = report.problems.map((p) => p.kind);
    expect(kinds).toContain("repeated-error");
    expect(kinds).toContain("test-recovered");
    expect(kinds).toContain("task-cancelled");
    expect(report.problems.find((p) => p.kind === "long-wait")).toMatchObject({ durationMs: 3 * 60_000, subject: "permission" });
    const repeated = report.problems.find((p) => p.kind === "repeated-error")!;
    expect(repeated).toMatchObject({ count: 2, subject: "Edit totals.ts" });
    expect(report.problems.find((p) => p.kind === "test-recovered")).toMatchObject({ count: 2, subject: "bun test totals" });
    for (const problem of report.problems.filter((p) => p.kind !== "task-cancelled")) expect(problem.messageId).toBeNumber();
    expect(report.problems.map((p) => p.id)).toEqual(report.problems.map((_, i) => `p${i + 1}`));
  });

  test("a test that never passes again is failing, not recovered", () => {
    const data = session();
    data.messages = data.messages.filter((message) => !(message.role === "activity" && message.recordedAt === at(14)));
    expect(analyzeSession(data).problems.find((p) => p.subject === "bun test totals")!.kind).toBe("test-failing");
  });

  test("a long wait for a permission is a problem; a short one is not", () => {
    const data = session();
    expect(longWaitMs).toBe(60_000);
    data.events = [
      { id: 1, conversationId: "c1", actorId: "principal:r", kind: "permission", at: at(6), data: { version: 2, id: "q", phase: "asked", engine: "claude", projectId: "r", isQuestion: false } },
      { id: 2, conversationId: "c1", actorId: "principal:r", kind: "permission", at: at(6.5), data: { version: 2, id: "q", phase: "answered", engine: "claude", projectId: "r", isQuestion: false, allow: true } },
    ];
    expect(analyzeSession(data).problems.some((p) => p.kind === "long-wait")).toBe(false);
    data.events[1]!.at = at(12);
    const wait = analyzeSession(data).problems.find((p) => p.kind === "long-wait");
    expect(wait?.durationMs).toBe(6 * 60_000);
  });

  test("an empty session gives an empty report, not an error", () => {
    const empty = analyzeSession({ conversation, messages: [], tasks: [], events: [] });
    expect(empty).toMatchObject({ timeline: [], problems: [], numbers: { turns: 0, durationMs: 0 } });
  });
});

describe("reading", () => {
  const report = analyzeSession(session());
  const good = { kind: "Bug fix", size: "m", impacts: [{ problem: "p1", impact: "Cost five minutes." }, { problem: "p99", impact: "unknown id" }], rewrite: "Fix it." };

  test("takes the JSON out of a fenced answer, keeps only known problems, normalizes the size", () => {
    const reading = parseReading("```json\n" + JSON.stringify(good) + "\n```", report)!;
    expect(reading.size).toBe("M");
    expect(reading.impacts).toEqual([{ problem: "p1", impact: "Cost five minutes." }]);
  });

  test("refuses what does not fit the shape", () => {
    for (const bad of ["no json", "{", JSON.stringify({ ...good, size: "HUGE" }), JSON.stringify({ ...good, rewrite: "" }), JSON.stringify({ ...good, impacts: "x" })])
      expect(parseReading(bad, report)).toBeUndefined();
  });

  test("the prompt carries the request and the problem ids, in the language asked", () => {
    const prompt = readingPrompt(report, "pt");
    expect(prompt).toContain("Portuguese");
    expect(prompt).toContain("Fix the total with coupon and shipping");
    expect(prompt).toContain('"id":"p1"');
  });
});

test("a delegate summary is its first useful line, without markdown marks", () => {
  const report = analyzeSession({ ...session(), tasks: [task({ result: "## Resultado\n\n---\n- **Feito**: `total` em [totals.ts](src/totals.ts)" })] });
  expect(report.numbers.delegates[0]!.outcome).toBe("Feito: total em totals.ts");
});

test("a delegate summary keeps code and literal underscores while dropping paired marks", () => {
  const summaryOf = (result: string) =>
    analyzeSession({ ...session(), tasks: [task({ result })] }).numbers.delegates[0]!.outcome;
  expect(summaryOf("**Feito**: ~~antes~~ `__init__.py` e __init__.py")).toBe("Feito: antes __init__.py e __init__.py");
  expect(summaryOf("usa `abc``def` e ``a`b``")).toBe("usa abc``def e a`b");
  expect(summaryOf("__Bem feito__ em `a**b**` e src/**/a.ts, src/**/b.ts")).toBe("Bem feito em a**b** e src/**/a.ts, src/**/b.ts");
});

describe("orchestration numbers", () => {
  const usage = (actorId: string, inputTokens: number, outputTokens: number) =>
    ({
      id: next++, conversationId: "c1", actorId, kind: "usage", at: at(15),
      data: { version: 2, engine: "codex", projectId: "r", model: "m", delta: { inputTokens, outputTokens }, sessionTotal: { inputTokens, outputTokens }, approximate: false },
    }) as unknown as SessionData["events"][number];
  const change = (status: string) => ({ status, preparationMs: 15, integrationMs: 50, integrationFailures: status === "conflict" ? 1 : 0 }) as Task["changeSet"];
  const tasks = [
    task({ id: "a", task: "implement", createdAt: at(0), startedAt: at(1), completedAt: at(5), changeSet: change("applied") }),
    task({ id: "b", task: "implement", createdAt: at(0), startedAt: at(3), completedAt: at(7), changeSet: change("conflict"), retryOf: "a" }),
    task({ id: "c", task: "review", createdAt: at(8), startedAt: at(10), completedAt: at(11) }),
    task({ id: "d", state: "queued", createdAt: at(12), startedAt: undefined, completedAt: undefined }),
  ];
  const { numbers } = analyzeSession({ conversation, messages: [], tasks, events: [usage("a", 100, 20), usage("b", 0, 0)] });
  const totals = numbers.orchestration!;

  test("queue, wall time against summed time, retries, integration and usage coverage", () => {
    expect(totals).toMatchObject({
      tasks: 4,
      queue: { tasks: 3, totalMs: 6 * 60_000, maxMs: 3 * 60_000 },
      execution: { tasks: 3, wallMs: 7 * 60_000, sumMs: 9 * 60_000 },
      retries: { tasks: 1, durationMs: 4 * 60_000, tokens: 0 },
      changes: { total: 2, integrated: 1, conflicted: 1, preparationMs: 30, integrationMs: 100, failedAttempts: 1 },
      tasksWithUsage: 2,
    });
    expect(numbers.delegates.map((delegate) => delegate.usageReported)).toEqual([true, true, false, false]);
  });

  test("task kinds are kept apart and what was not measured is absent, not zero", () => {
    expect(totals.byKind.map(({ kind, tasks }) => [kind, tasks])).toEqual([["implement", 2], ["review", 1], [undefined, 1]]);
    const [, review, unclassified] = totals.byKind;
    expect(review!.retries).toEqual({ tasks: 0 });
    expect(unclassified!.queue).toBeUndefined();
    expect(unclassified!.execution).toBeUndefined();
    expect(analyzeSession({ conversation, messages: [], tasks: [], events: [] }).numbers.orchestration).toBeUndefined();
  });
});

test("interrupted and corrupt retry records do not distort measured durations", async () => {
  const { orchestration } = await import("../src/adapters/insights/orchestration");
  const attempts = [
    task({ id: "first", retryOf: "prior", startedAt: at(1), completedAt: at(2) }),
    task({ id: "lost", retryOf: "first", state: "unknown", startedAt: at(3), completedAt: undefined }),
    task({ id: "invalid", retryOf: "lost", startedAt: "bad", completedAt: at(5) }),
  ];
  const totals = orchestration(attempts.map(attempt => ({
    task: attempt,
    delegate: { ...attempt, outcome: undefined, tokens: 0, usageReported: attempt.id === "first" },
  })));
  expect(totals.execution).toEqual({ tasks: 1, sumMs: 60_000, wallMs: 60_000 });
  expect(totals.retries).toEqual({ tasks: 3, timed: 1, withUsage: 1, tokens: 0, durationMs: 60_000 });
});

test("observed route cost counts failed attempts and requires comparable outcomes and full pricing", async () => {
  const { orchestration } = await import("../src/adapters/insights/orchestration");
  function samples(model: string, costUsd: number, successes: number, partial = false) {
    return Array.from({ length: 5 }, (_, index) => {
      const accepted = index < successes;
      const attempt = task({
        model, task: "implement", routeTier: "balanced",
        outcome: { verdict: accepted ? "success" : "failure", reason: "test", evaluatedAt: at(1) },
        changeSet: { status: accepted ? "applied" : "pending" } as Task["changeSet"],
      });
      return { task: attempt, delegate: { ...attempt, outcome: undefined, tokens: 100, costUsd, costPartial: partial } };
    });
  }
  const { deliveryCosts } = orchestration([
    ...samples("first", 2, 4), ...samples("second", 1, 4),
    ...samples("third", 0.1, 2), ...samples("partial", 0.01, 5, true),
  ]);
  expect(deliveryCosts?.[0]).toMatchObject({ costPerAcceptedUsd: 2.5, lowerCostPeer: { model: "second" } });
  expect(deliveryCosts?.[1]?.lowerCostPeer).toBeUndefined();
  expect(deliveryCosts?.[3]?.costPerAcceptedUsd).toBeUndefined();
});
