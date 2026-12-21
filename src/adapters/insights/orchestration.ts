import { compareDeliveryCosts, deliveryCosts } from "./delivery-costs";
import { durationBetween } from "../../domain/task-metrics";
import type {
  DelegateNumbers,
  Orchestration,
  OrchestrationNumbers,
} from "../../domain/insights";
import type { Task } from "../../domain/types";
import { terminalStates } from "../../domain/types";

export interface MeasuredDelegate {
  task: Task;
  delegate: DelegateNumbers;
}

interface Interval {
  from: number;
  to: number;
}

export function taskEndedAt(task: Task): string | undefined {
  return (
    task.completedAt ??
    (terminalStates.includes(task.state) ? task.updatedAt : undefined)
  );
}

const sumOf = (amounts: readonly number[]) =>
  amounts.reduce((sum, amount) => sum + amount, 0);

const measuredDuration = (from?: string, to?: string) =>
  durationBetween(from, to) ?? [];

function wallClockMs(intervals: readonly Interval[]): number {
  let coveredUntil = -Infinity;
  let wallMs = 0;
  for (const { from, to } of [...intervals].sort(
    (left, right) => left.from - right.from,
  )) {
    wallMs += Math.max(0, to - Math.max(from, coveredUntil));
    coveredUntil = Math.max(coveredUntil, to);
  }
  return wallMs;
}

function queueNumbers(tasks: readonly Task[]) {
  const waits = tasks.flatMap((task) =>
    measuredDuration(task.createdAt, task.startedAt),
  );
  if (!waits.length) return {};
  return {
    queue: {
      tasks: waits.length,
      totalMs: sumOf(waits),
      maxMs: Math.max(...waits),
    },
  };
}

function executionNumbers(tasks: readonly Task[]) {
  const intervals = tasks.flatMap((task) => {
    if (
      !task.startedAt ||
      durationBetween(task.startedAt, task.completedAt) === undefined
    )
      return [];
    const from = Date.parse(task.startedAt);
    return [{ from, to: Date.parse(task.completedAt!) }];
  });
  if (!intervals.length) return {};
  return {
    execution: {
      tasks: intervals.length,
      wallMs: wallClockMs(intervals),
      sumMs: sumOf(intervals.map(({ from, to }) => to - from)),
    },
  };
}

function retryNumbers(measured: readonly MeasuredDelegate[]) {
  const retries = measured.filter(
    ({ task }) => task.retryOf || task.escalatedFrom,
  );
  const durations = retries.flatMap(({ task }) =>
    measuredDuration(task.startedAt, task.completedAt),
  );
  const reportedTokens = retries.flatMap(({ delegate }) =>
    delegate.usageReported ? [delegate.tokens] : [],
  );
  return {
    tasks: retries.length,
    ...(retries.length && {
      timed: durations.length,
      withUsage: reportedTokens.length,
    }),
    ...(durations.length ? { durationMs: sumOf(durations) } : {}),
    ...(reportedTokens.length ? { tokens: sumOf(reportedTokens) } : {}),
  };
}

function changeMeasurements(tasks: readonly Task[]) {
  const changes = tasks.flatMap((task) => task.changeSet ?? []);
  const preparation = changes.flatMap((change) => change.preparationMs ?? []);
  const integration = changes.flatMap((change) => change.integrationMs ?? []);
  return {
    total: changes.length,
    integrated: changes.filter((change) => change.status === "applied").length,
    conflicted: changes.filter((change) => change.status === "conflict").length,
    ...(preparation.length && { preparationMs: sumOf(preparation) }),
    ...(integration.length && {
      integrationMs: sumOf(integration),
      failedAttempts: sumOf(
        changes.map((change) => change.integrationFailures ?? 0),
      ),
    }),
  };
}

function orchestrationNumbers(
  measured: readonly MeasuredDelegate[],
): OrchestrationNumbers {
  const tasks = measured.map(({ task }) => task);
  return {
    tasks: tasks.length,
    ...queueNumbers(tasks),
    ...executionNumbers(tasks),
    retries: retryNumbers(measured),
    changes: changeMeasurements(tasks),
    tasksWithUsage: measured.filter(({ delegate }) => delegate.usageReported)
      .length,
  };
}

export function orchestration(
  measured: readonly MeasuredDelegate[],
): Orchestration {
  const routes = deliveryCosts(measured);
  compareDeliveryCosts(routes);
  const kinds = [...new Set(measured.map(({ task }) => task.task))];
  return {
    ...orchestrationNumbers(measured),
    ...(routes.length && { deliveryCosts: routes }),
    byKind: kinds.map((kind) => ({
      ...(kind ? { kind } : {}),
      ...orchestrationNumbers(
        measured.filter(({ task }) => task.task === kind),
      ),
    })),
  };
}
