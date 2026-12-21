import { expect, test } from "bun:test";
import {
  orderedQueue,
  suggestedEditors,
} from "../src/application/delegation-capacity";
import type { Task } from "../src/domain/types";
import { startGoal } from "../src/domain/goal";

const now = new Date();
const timestamp = now.toISOString();
const queued = (id: string, fields: Partial<Task> = {}) =>
  ({ id, state: "queued", createdAt: timestamp, ...fields }) as Task;

test("a tie favors a prerequisite but priority and aging still take precedence", () => {
  const tasks = [
    queued("independent"),
    queued("interface"),
    queued("consumer", { dependsOn: ["interface"] }),
    queued("urgent", { priority: "high" }),
  ];
  expect(orderedQueue(tasks, now.getTime()).map((task) => task.id)).toEqual([
    "urgent",
    "interface",
    "independent",
    "consumer",
  ]);
});

test("editor recommendation reserves verification and respects cost, usage coverage, conflicts and active work", () => {
  const goal = startGoal("test", now);
  const deliveries = ["a", "b", "c"].map((id) =>
    queued(id, {
      editing: true,
      state: "completed",
      completedAt: timestamp,
    }),
  );
  goal.budget = { maxTokens: 300, maxCostUsd: 5 };
  const usage = new Map(
    deliveries.map((task) => [
      task.id,
      { costUsd: 1, inputTokens: 80, outputTokens: 20 },
    ]),
  );
  expect(suggestedEditors(5, deliveries, usage, goal)).toBe(2);
  goal.costUsd = 4;
  expect(suggestedEditors(5, deliveries, usage, goal)).toBe(0);
  expect(
    suggestedEditors(5, [...deliveries, queued("waiting")], new Map(), goal),
  ).toBe(4);
  deliveries[0]!.changeSet = { status: "conflict" } as Task["changeSet"];
  expect(suggestedEditors(5, deliveries, usage)).toBe(1);
});

test("declared edit paths reject competing owners without blocking independent edits and comparisons", async () => {
  const { reserveEditScope } = await import("../src/application/edit-scope");
  const editor = queued("editing", {
    editing: true,
    rootId: "r",
    writePaths: ["src/components"],
    group: "a",
  });
  const claim = (path: string, group?: string) =>
    reserveEditScope([editor], {
      editing: true,
      rootId: "r",
      writePaths: [path],
      group,
    });
  expect(() => claim("src/components/row.ts")).toThrow();
  expect(() => claim("src")).toThrow();
  expect(() => claim("../foo")).toThrow();
  expect(claim("src/components-old")).toEqual(["src/components-old"]);
  expect(claim("src/components", "a")).toEqual(["src/components"]);
  editor.state = "completed";
  editor.changeSet = {
    status: "pending",
    patch: "+changed",
  } as Task["changeSet"];
  expect(() => claim("src")).toThrow();
  editor.changeSet!.status = "applied";
  expect(claim("src")).toEqual(["src"]);
});
