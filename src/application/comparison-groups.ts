import { taskMetrics } from "../domain/task-metrics";
import { type EngineId, type Task, type Usage } from "../domain/types";
import { patchStats } from "./patch-stats";

const testLinePattern =
  /\b(bun\s+test|npm\s+test|pnpm\s+test|yarn\s+test|pytest|cargo\s+test|go\s+test|vitest|jest|\d+\s+pass(?:ed|aram|ou)?|\d+\s+fail(?:ed|haram|hou)?|test(?:e|es|s)?\b)/i;

export function extractTestReport(result?: string): string | undefined {
  const clean = result?.trim();
  if (!clean) return undefined;
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*+#>\s]+/, "").trim())
    .filter(Boolean);
  if (!lines.length) return undefined;
  const matched = lines.filter((line) => testLinePattern.test(line));
  const picked = matched.length ? matched.slice(0, 2).join(" · ") : lines.at(-1)!;
  return picked.length > 160 ? `${picked.slice(0, 159)}…` : picked;
}

export interface ComparisonParticipant {
  task: Task;
  engine: EngineId;
  model?: string;
  effort?: string;
  state: Task["state"];
  status: "pending" | "applied" | "conflict" | "discarded" | "unknown";
  durationMs?: number;
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  testReport?: string;
  canChoose: boolean;
}

export interface ComparisonGroup {
  group: string;
  prompt: string;
  createdAt: string;
  winnerId?: string;
  participants: ComparisonParticipant[];
}

export function groupComparisons(
  tasks: readonly Task[],
  usage: Readonly<Record<string, Usage>> | ReadonlyMap<string, Usage> = {},
): ComparisonGroup[] {
  const getUsage = (id: string): Usage | undefined =>
    usage instanceof Map ? usage.get(id) : (usage as Readonly<Record<string, Usage>>)[id];
  const byGroup = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.group) continue;
    const groupedTasks = byGroup.get(task.group) ?? [];
    groupedTasks.push(task);
    byGroup.set(task.group, groupedTasks);
  }
  const groups: ComparisonGroup[] = [];
  for (const [group, groupedTasks] of byGroup) {
    const items = [...groupedTasks].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
    const winner = items.find((task) => task.changeSet?.status === "applied");
    const participants = items.map((task) => describeParticipant(task, getUsage(task.id), !!winner));
    groups.push({
      group,
      prompt: items[0]?.prompt ?? "",
      createdAt: items[0]?.createdAt ?? "",
      winnerId: winner?.id,
      participants,
    });
  }
  return groups.reverse();
}

function describeParticipant(task: Task, usage: Usage | undefined, hasWinner: boolean): ComparisonParticipant {
  const metrics = taskMetrics(task, usage);
  const changeSet = task.changeSet;
  const stats =
    changeSet?.filesChanged !== undefined
      ? {
          filesChanged: changeSet.filesChanged,
          linesAdded: changeSet.linesAdded ?? 0,
          linesRemoved: changeSet.linesRemoved ?? 0,
        }
      : patchStats(changeSet?.patch);
  const status: ComparisonParticipant["status"] = task.discarded
    ? "discarded"
    : (changeSet?.status ?? "pending");
  const canChoose =
    !hasWinner &&
    !task.discarded &&
    changeSet?.status === "pending" &&
    (!!changeSet.resultCommit || task.state === "completed");
  return {
    task,
    engine: task.engine,
    model: task.model,
    effort: task.effort,
    state: task.state,
    status,
    durationMs: metrics.durationMs,
    tokens: metrics.tokens,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    costUsd: metrics.costUsd,
    filesChanged: stats.filesChanged,
    linesAdded: stats.linesAdded,
    linesRemoved: stats.linesRemoved,
    testReport: extractTestReport(task.result),
    canChoose,
  };
}
