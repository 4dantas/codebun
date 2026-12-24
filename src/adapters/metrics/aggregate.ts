import { measurePerformance } from "./performance";
import { durationBetween } from "../../domain/task-metrics";
import type { StoredEvent } from "../../domain/types";
import {
  delegateBuckets,
  nativeAgentBuckets,
  toolBuckets,
} from "./outcome-buckets";
import {
  compositeKey,
  metricsScope,
  type MetricsScope,
} from "./scope";
import type { MetricsEvent, MetricsInput } from "./types";
import type { Metrics, MetricsFilter } from "../../domain/metrics";
import { modelTally, usageTally, type MeteredUsageBucket, type ModelTally } from "./usage-buckets";

type EventOf<Kind> = Extract<MetricsEvent, { kind: Kind }>;

function eventTally(scope: MetricsScope, models: ModelTally) {
  const usage = usageTally(scope, models);
  const latestNative = new Map<string, StoredEvent<"subagent">>();
  const latestTools = new Map<string, StoredEvent<"tool">>();
  const calls = new Map<string, StoredEvent<"call">>();
  const permissions = {
    asked: 0,
    answered: 0,
    allowed: 0,
    denied: 0,
    questions: 0,
  };
  const dictations = { count: 0, characters: 0, durationMs: 0, failed: 0 };
  const errors = { count: 0, isApproximate: false };

  const addTool = (event: EventOf<"tool">) => {
    const key = compositeKey(
      event.conversationId,
      event.actorId,
      event.data.id,
    );
    const previous = latestTools.get(key);
    latestTools.set(key, {
      ...event,
      data: {
        ...previous?.data,
        ...event.data,
        kind: event.data.kind ?? previous?.data.kind,
      },
    });
  };

  const addSession = (event: EventOf<"session">) => {
    const meta = scope.describe(event);
    if (!scope.includes(meta.projectId, event.at)) return;
    if (meta.engine)
      models.record(
        meta.engine,
        meta.projectId,
        { ...event, nativeId: meta.nativeId },
        meta.model,
        meta.effort,
        !event.data.version,
      );
    const callKey = compositeKey(event.conversationId, event.actorId);
    if (
      event.actorId.startsWith("call:") &&
      !event.data.version &&
      !calls.has(callKey)
    )
      calls.set(callKey, {
        ...event,
        kind: "call",
        data: {
          version: 2,
          phase: "started",
          startedAt: event.at,
          engine: event.data.engine,
          projectId: meta.projectId,
        },
      });
  };

  const addPermission = (event: EventOf<"permission">) => {
    if (!scope.includes(event.data.projectId, event.at)) return;
    if (event.data.phase === "asked") {
      permissions.asked++;
      if (event.data.isQuestion) permissions.questions++;
    } else {
      permissions.answered++;
      event.data.allow ? permissions.allowed++ : permissions.denied++;
    }
  };

  const addDictation = (event: EventOf<"dictation">) => {
    if (!scope.includes(scope.describe(event).projectId, event.at)) return;
    dictations.count++;
    dictations.characters += event.data.characters;
    dictations.durationMs +=
      durationBetween(event.data.startedAt, event.data.completedAt) ?? 0;
    if (event.data.outcome === "failed") dictations.failed++;
  };

  const addError = (event: EventOf<"error">) => {
    const projectId = event.data.projectId ?? scope.describe(event).projectId;
    if (!scope.includes(projectId, event.at)) return;
    errors.count++;
    errors.isApproximate ||= !event.data.version;
  };

  const add = (event: MetricsEvent) => {
    if (event.kind === "usage") usage.add(event);
    else if (event.kind === "subagent")
      latestNative.set(
        compositeKey(event.conversationId, event.actorId, event.data.id),
        event,
      );
    else if (event.kind === "tool") addTool(event);
    else if (event.kind === "call")
      calls.set(compositeKey(event.conversationId, event.actorId), event);
    else if (event.kind === "session") addSession(event);
    else if (event.kind === "permission") addPermission(event);
    else if (event.kind === "dictation") addDictation(event);
    else if (event.kind === "error") addError(event);
  };

  return {
    add,
    usage,
    latestNative,
    latestTools,
    calls,
    permissions,
    dictations,
    errors,
  };
}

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
    approximate:
      tally.usage.isApproximate() ||
      tally.errors.isApproximate ||
      delegates.isApproximate ||
      tools.isApproximate ||
      calls.approximate ||
      modelBuckets.some((model) => model.approximate),
    toolRetentionDays: 30,
  };
}
