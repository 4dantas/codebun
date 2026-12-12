import { expect, test } from "bun:test";
import type { Task } from "../../domain/types";
import { normalizeUsage } from "../../domain/usage";
import { analyzeSession, type SessionData } from "./analyze";

test("model and delegate costs preserve zero, missing and partial reports", () => {
  const at = "2026-12-11T12:00:00Z";
  const conversation: SessionData["conversation"] = {
    id: "conversation",
    title: "Costs",
    engine: "claude",
    workspace: { id: "workspace", name: "Workspace", activeRootId: "project", folders: [] },
    mode: "auto",
    generation: 1,
    createdAt: at,
  };
  const agents: Pick<Task, "id" | "engine">[] = [
    { id: "known", engine: "claude" },
    { id: "unknown", engine: "codex" },
    { id: "mixed", engine: "claude" },
  ];
  const tasks = agents.map((agent): Task => ({
    ...agent,
    state: "completed",
    createdAt: at,
    updatedAt: at,
    rootId: "project",
    conversationId: conversation.id,
    parentId: "principal:project",
    prompt: "Measure usage",
    depth: 1,
    editing: false,
    generation: 1,
  }));
  const usage = (id: number, task: typeof tasks[number], model: string, costUsd?: number) => ({
    id, conversationId: conversation.id, actorId: task.id, at, kind: "usage" as const,
    data: normalizeUsage({ inputTokens: 5, costUsd }, undefined, {
      engine: task.engine, model, projectId: "project", nativeId: task.id,
    }),
  });
  const report = analyzeSession({
    conversation, tasks, messages: [],
    events: [
      usage(1, tasks[0]!, "zero", 0),
      usage(2, tasks[1]!, "none"),
      usage(3, tasks[2]!, "mix", 2),
      usage(4, tasks[2]!, "mix"),
    ],
  });
  expect(report.numbers.engines.map(({ costUsd }) => costUsd)).toEqual([0, undefined, 2]);
  expect(report.numbers.delegates.map(({ costUsd }) => costUsd)).toEqual([0, undefined, 2]);
  expect(report.numbers.engines[2]).toHaveProperty("costPartial", true);
  expect(report.numbers.delegates[2]).toHaveProperty("costPartial", true);
  expect(report.numbers.comparison?.[0]).toMatchObject({ costUsd: 2, costPartial: true });
});
