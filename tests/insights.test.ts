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
