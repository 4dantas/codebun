import { durationBetween } from "../../domain/task-metrics";
import type { StoredEvent, Task } from "../../domain/types";
import { terminalStates } from "../../domain/types";
import { compositeKey, type MetricsScope } from "./scope";
import type { DelegateBucket, OutcomeBucket, ToolBucket } from "../../domain/metrics";

function addTimedOutcome(
  bucket: OutcomeBucket,
  startedAt: string | number | undefined,
  completedAt: string | number | undefined,
) {
  bucket.count++;
  const elapsedMs = durationBetween(startedAt, completedAt);
  if (elapsedMs !== undefined) {
    bucket.durationMs += elapsedMs;
    bucket.timedCount++;
  }
}

export function delegateBuckets(tasks: readonly Task[], scope: MetricsScope) {
  const buckets = new Map<string, DelegateBucket>();
  let isApproximate = false;
  for (const task of tasks) {
    const startedAt = task.startedAt ?? task.createdAt;
    if (!scope.includes(task.rootId, startedAt)) continue;
    const key = compositeKey(
      task.rootId,
      task.engine,
      task.state,
      task.editing,
    );
    const bucket = buckets.get(key) ?? {
      projectId: task.rootId,
      engine: task.engine,
      outcome: task.state,
      editing: task.editing,
      count: 0,
      durationMs: 0,
      timedCount: 0,
      approximate: false,
    };
    addTimedOutcome(bucket, task.startedAt, task.completedAt);
    const lacksTimestamps =
      !task.startedAt ||
      (terminalStates.includes(task.state) && !task.completedAt);
    bucket.approximate ||= lacksTimestamps;
    isApproximate ||= lacksTimestamps;
    buckets.set(key, bucket);
  }
  return { buckets: [...buckets.values()], isApproximate };
}

export function nativeAgentBuckets(
  latestEvents: Iterable<StoredEvent<"subagent">>,
  scope: MetricsScope,
) {
  const buckets = new Map<string, OutcomeBucket>();
  for (const event of latestEvents) {
    const agent = event.data;
    if (
      !scope.includes(agent.projectId, new Date(agent.startedAt).toISOString())
    )
      continue;
    const key = compositeKey(agent.projectId, agent.engine, agent.state);
    const bucket = buckets.get(key) ?? {
      engine: agent.engine,
      projectId: agent.projectId,
      outcome: agent.state,
      count: 0,
      durationMs: 0,
      timedCount: 0,
      approximate: false,
    };
    addTimedOutcome(bucket, agent.startedAt, agent.completedAt);
    buckets.set(key, bucket);
  }
  return [...buckets.values()];
}

export function toolBuckets(
  latestEvents: Iterable<StoredEvent<"tool">>,
  scope: MetricsScope,
) {
  const buckets = new Map<string, ToolBucket>();
  let isApproximate = false;
  for (const event of latestEvents) {
    const meta = scope.describe(event);
    const projectId = event.data.projectId ?? meta.projectId;
    if (!scope.includes(projectId, event.at)) continue;
    const engine = event.data.engine ?? meta.engine;
    const kind = event.data.kind ?? "other";
    const key = compositeKey(projectId, engine, kind);
    const bucket = buckets.get(key) ?? {
      engine,
      projectId,
      kind,
      count: 0,
      failed: 0,
      approximate: false,
    };
    bucket.count++;
    if (/fail|error/i.test(event.data.state)) bucket.failed++;
    bucket.approximate ||= !event.data.engine;
    isApproximate ||= bucket.approximate;
    buckets.set(key, bucket);
  }
  return { buckets: [...buckets.values()], isApproximate };
}
