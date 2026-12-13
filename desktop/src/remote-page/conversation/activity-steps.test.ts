import { expect, test } from "bun:test";
import type { Message } from "../../contracts/protocol";
import {
  formatStepDuration,
  groupThreadRows,
  summarizeActivity,
  type ThreadItem,
} from "./activity-steps";

let nextId = 1;
const row = (role: Message["role"], text: string): Message => ({
  id: nextId++,
  conversationId: "conversation",
  actorId: "principal",
  role,
  text,
  recordedAt: "2026-12-12T10:00:00.000Z",
});
const step = (fields: Record<string, unknown>) =>
  row("activity", JSON.stringify({ title: "Tool", state: "completed", ...fields }));

const activitySteps = (items: ThreadItem[], index: number) => {
  const item = items[index];
  if (item?.kind !== "activity") throw new Error(`item ${index} is not an activity group`);
  return item.steps;
};

test("activity groups stay in conversation order between messages", () => {
  const items = groupThreadRows(
    [
      row("user", "fix the build"),
      step({ title: "Read", target: "a.ts" }),
      step({ title: "Edit", target: "a.ts" }),
      row("reasoning", "hidden"),
      row("assistant", "done"),
      step({ title: "Run", target: "bun test" }),
      row("assistant", "tests pass"),
    ],
    false,
  );
  expect(items.map((item) => item.kind)).toEqual([
    "message",
    "activity",
    "message",
    "activity",
    "message",
  ]);
  expect(activitySteps(items, 1).map((activity) => activity.label)).toEqual([
    "Read · a.ts",
    "Edit · a.ts",
  ]);
  const lastReply = items[4];
  expect(lastReply?.kind === "message" && lastReply.previous?.text).toBe("done");
});

test("repeated steps merge into one row with a count and summed duration", () => {
  const items = groupThreadRows(
    [
      step({ title: "Search", target: "foo", durationMs: 200 }),
      step({ title: "Search", target: "foo", durationMs: 300 }),
      step({ title: "Search", target: "foo" }),
      step({ title: "Search", target: "bar" }),
    ],
    false,
  );
  const steps = activitySteps(items, 0);
  expect(steps.map(({ label, repeatCount, durationMs }) => ({ label, repeatCount, durationMs }))).toEqual([
    { label: "Search · foo", repeatCount: 3, durationMs: 500 },
    { label: "Search · bar", repeatCount: 1, durationMs: undefined },
  ]);
  expect(summarizeActivity(steps)).toMatchObject({ total: 4, done: 4, durationMs: 500 });
});

test("failures keep their detail and never merge, running steps depend on a live session", () => {
  const rows = [
    step({ title: "Run", target: "bun test", state: "failed", detail: "  exit 1  " }),
    step({ title: "Run", target: "bun test", state: "failed", detail: "exit 1" }),
    step({ title: "Read", target: "b.ts", state: "running" }),
  ];
  const finished = activitySteps(groupThreadRows(rows, false), 0);
  expect(finished.map((activity) => [activity.state, activity.detail])).toEqual([
    ["failed", "exit 1"],
    ["failed", "exit 1"],
    ["unfinished", undefined],
  ]);
  expect(summarizeActivity(finished)).toMatchObject({ total: 3, failed: 2, unfinished: 1, running: 0 });
  const live = activitySteps(groupThreadRows(rows, true), 0);
  expect(live.at(-1)?.state).toBe("running");
});

test("progress text replaces the title while running and invalid durations are ignored", () => {
  const steps = activitySteps(
    groupThreadRows(
      [
        step({ title: "Fetch page", progress: "Fetching", target: "example.org", state: "running", durationMs: -5 }),
        step({ title: "Fetch page", progress: "Fetching", target: "example.org", durationMs: "slow" }),
      ],
      true,
    ),
    0,
  );
  expect(steps.map(({ label, durationMs }) => ({ label, durationMs }))).toEqual([
    { label: "Fetching example.org", durationMs: undefined },
    { label: "Fetch page example.org", durationMs: undefined },
  ]);
});

test("durations under a second show milliseconds", () => {
  expect(formatStepDuration(240.4)).toBe("240ms");
  expect(formatStepDuration(65_000)).toBe("1min 5s");
});

test("path and line become a location that keeps different places from merging", () => {
  const steps = activitySteps(
    groupThreadRows(
      [
        step({ title: "Edit", path: "src/a.ts", line: 12 }),
        step({ title: "Edit", path: "src/a.ts", line: 40 }),
        step({ title: "Edit", path: "src/a.ts", line: 40 }),
        step({ title: "Read", target: "src/b.ts", path: "src/b.ts", line: 0 }),
        step({ title: "List", path: 7, detail: 3 }),
      ],
      false,
    ),
    0,
  );
  expect(steps.map(({ location, repeatCount, detail }) => ({ location, repeatCount, detail }))).toEqual([
    { location: "src/a.ts:12", repeatCount: 1, detail: undefined },
    { location: "src/a.ts:40", repeatCount: 2, detail: undefined },
    { location: undefined, repeatCount: 1, detail: undefined },
    { location: undefined, repeatCount: 1, detail: undefined },
  ]);
});

test("running activity is scoped to the current actor and turn", () => {
  const items = groupThreadRows([
    step({ state: "running" }),
    row("user", "new turn"),
    { ...step({ state: "running" }), actorId: "idle" },
    step({ state: "running" }),
    step({ state: "rejected" }),
    step({ state: "aborted" }),
  ], new Set(["principal"]));
  expect(activitySteps(items, 0)[0]!.state).toBe("unfinished");
  expect(activitySteps(items, 2).map((step) => step.state)).toEqual(["unfinished", "running", "failed", "cancelled"]);
});
