import { terminalStates, type Task, type UsageTotals } from "./types";

export const durationBetween = (
  start?: string | number,
  end?: string | number,
) => {
  if (start === undefined || end === undefined) return undefined;
  const elapsedMs =
    (typeof end === "number" ? end : Date.parse(end)) -
    (typeof start === "number" ? start : Date.parse(start));
  return Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : undefined;
};

export function taskMetrics(
  task: Pick<
    Task,
    "state" | "startedAt" | "completedAt" | "createdAt" | "updatedAt"
  >,
  usage?: UsageTotals,
) {
  const durationMs =
    durationBetween(task.startedAt, task.completedAt) ??
    (terminalStates.includes(task.state)
      ? durationBetween(
          task.startedAt ?? task.createdAt,
          task.completedAt ?? task.updatedAt,
        )
      : undefined);
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  return {
    durationMs,
    tokens: inputTokens + outputTokens,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    costUsd: usage?.costUsd,
  };
}
