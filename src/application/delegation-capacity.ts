import {
  terminalStates,
  type GoalState,
  type Task,
  type Usage,
} from "../domain/types";

const recentSampleSize = 12;
const minimumSamples = 3;
const integrationReserve = 1;
const priorityIntervalMs = 60_000;

function affordableCount(
  remaining: number,
  samples: number[],
  fallback: number,
) {
  if (remaining <= 0) return 0;
  const measured = samples.filter(
    (amount) => amount > 0 && Number.isFinite(amount),
  );
  if (measured.length < minimumSamples) return fallback;
  const average =
    measured.reduce((sum, amount) => sum + amount, 0) / measured.length;
  return Math.max(0, Math.floor(remaining / average) - integrationReserve);
}

export function suggestedEditors(
  limit: number,
  tasks: readonly Task[],
  usage: ReadonlyMap<string, Usage>,
  goal?: GoalState,
) {
  const active = tasks.filter((task) => !terminalStates.includes(task.state));
  const available = Math.max(0, limit - active.length);
  const recent = tasks
    .filter(
      (task) =>
        task.editing &&
        task.completedAt &&
        (!goal?.startedAt || task.createdAt >= goal.startedAt),
    )
    .sort((left, right) => right.completedAt!.localeCompare(left.completedAt!))
    .slice(0, recentSampleSize);
  let suggested = available;
  if (recent[0]?.changeSet?.status === "conflict")
    suggested = Math.min(suggested, 1);
  if (goal?.status !== "active" || !goal.budget) return suggested;
  const reports = recent.map((task) => usage.get(task.id));
  const { maxTokens, maxCostUsd } = goal.budget;
  if (maxTokens) {
    const tokens = reports.flatMap((report) =>
      report?.inputTokens !== undefined && report.outputTokens !== undefined
        ? [report.inputTokens + report.outputTokens]
        : [],
    );
    suggested = Math.min(
      suggested,
      affordableCount(maxTokens - (goal.tokens ?? 0), tokens, available),
    );
  }
  if (maxCostUsd) {
    const costs = reports.flatMap((report) => report?.costUsd ?? []);
    suggested = Math.min(
      suggested,
      affordableCount(maxCostUsd - (goal.costUsd ?? 0), costs, available),
    );
  }
  return suggested;
}

function queuePriority(task: Task, now: number) {
  const age = Math.floor(
    (now - Date.parse(task.createdAt)) / priorityIntervalMs,
  );
  const priority =
    task.priority === "high" ? 3 : task.priority === "low" ? -1 : 0;
  return age + priority + (task.review ? 2 : task.task === "quick" ? 1 : 0);
}

export function orderedQueue(tasks: readonly Task[], now: number) {
  const queued = tasks.filter((task) => task.state === "queued");
  const dependents = new Map<string, number>();
  for (const task of queued)
    for (const prerequisite of task.dependsOn ?? [])
      dependents.set(prerequisite, (dependents.get(prerequisite) ?? 0) + 1);
  return queued.sort(
    (left, right) =>
      queuePriority(right, now) - queuePriority(left, now) ||
      (dependents.get(right.id) ?? 0) - (dependents.get(left.id) ?? 0),
  );
}
