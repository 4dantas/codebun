import { measurePerformance } from "./performance";
import { durationBetween } from "../../domain/task-metrics";
import type { StoredEvent } from "../../domain/types";
import {
  delegateBuckets,
  nativeAgentBuckets,
  toolBuckets,
} from "./outcome-buckets";
import { metricsScope, type MetricsScope } from "./scope";
import type { MetricsInput } from "./types";
import type { Metrics, MetricsFilter } from "../../domain/metrics";
import { eventTally } from "./event-tally";
import { modelTally } from "./model-tally";
import type { MeteredUsageBucket } from "./usage-buckets";

function summarizeCalls(
  calls: Iterable<StoredEvent<"call">>,
  scope: MetricsScope,
) {
  const summary = { started: 0, ended: 0, durationMs: 0, approximate: false };
  for (const event of calls) {
    if (!scope.includes(event.data.projectId, event.data.startedAt)) continue;
    summary.started++;
    if (event.data.phase === "ended") summary.ended++;
    summary.durationMs +=
      durationBetween(event.data.startedAt, event.data.completedAt) ?? 0;
    summary.approximate ||= !event.data.completedAt;
  }
  return summary;
}

export function aggregateMetrics(
  input: MetricsInput,
  filter: MetricsFilter = {},
): Metrics & { usage: MeteredUsageBucket[] } {
  const events = [...input.events].sort((left, right) => left.id - right.id);
  const scope = metricsScope(input, events, filter);
  const models = modelTally();
  const tally = eventTally(scope, models);
  const performance = measurePerformance(scope);
  const previous = filter.previousSince && filter.since
    ? measurePerformance(metricsScope(input, [], {
      projectId: filter.projectId, since: filter.previousSince, until: filter.since,
    }))
    : undefined;
  for (const event of events) {
    if (event.kind === "performance") {
      performance.add(event.data, event.at);
      previous?.add(event.data, event.at);
    } else tally.add(event);
  }
  const delegates = delegateBuckets(input.tasks, scope);
  const nativeAgents = nativeAgentBuckets(tally.latestNative.values(), scope);
  const tools = toolBuckets(tally.latestTools.values(), scope);
  const calls = summarizeCalls(tally.calls.values(), scope);
  const modelBuckets = models.summarize();
  return {
    performance: performance.summarize(input.tasks),
    previousPerformance: previous?.summarize(input.tasks),
    usage: [...tally.usage.buckets.values()],
    delegates: delegates.buckets,
    nativeAgents,
    models: modelBuckets,
    tools: tools.buckets,
    permissions: tally.permissions,
    calls,
    dictations: tally.dictations,
    errors: tally.errors.count,
    approximate: [
      tally.usage.isApproximate(),
      tally.errors.isApproximate,
      delegates.isApproximate,
      tools.isApproximate,
      calls.approximate,
      modelBuckets.some((model) => model.approximate),
    ].some(Boolean),
    toolRetentionDays: 30,
  };
}
