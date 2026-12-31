import type { UsageRecord } from "../../domain/types";
import { addUsage, tokenFields } from "../../domain/usage";
import { localDay } from "../../domain/local-day";
import { compositeKey, type MetricsScope } from "./scope";
import type { UsageBucket } from "../../domain/metrics";
import type { ModelTally } from "./model-tally";
import { usageRecords, type UsageEvent } from "./legacy-usage";

export interface MeteredUsageBucket extends UsageBucket {
  costPartial?: boolean;
}

type ModelDelta = [string | undefined, UsageRecord["delta"]];

const reportedDeltas = (record: UsageRecord): ModelDelta[] =>
  record.models && Object.keys(record.models).length
    ? Object.entries(record.models)
    : [[record.model, record.delta]];

const hasTokens = (delta: UsageRecord["delta"]) =>
  tokenFields.some((field) => delta[field] !== undefined);

function addModelDelta(
  buckets: Map<string, MeteredUsageBucket>,
  { record, day }: { record: UsageRecord; day: string },
  [model, delta]: ModelDelta,
) {
  const key = compositeKey(
    day,
    record.projectId,
    record.engine,
    model,
    record.effort,
  );
  const bucket = buckets.get(key) ?? {
    day,
    projectId: record.projectId,
    engine: record.engine,
    model,
    effort: record.effort,
    reports: 0,
    approximate: false,
  };
  if (delta.costUsd === undefined) bucket.costPartial = true;
  Object.assign(bucket, addUsage(bucket, delta));
  bucket.reports++;
  bucket.approximate ||= record.approximate;
  buckets.set(key, bucket);
}

export function usageTally(scope: MetricsScope, models: ModelTally) {
  const buckets = new Map<string, MeteredUsageBucket>();
  const toRecord = usageRecords();
  let isApproximate = false;

  const addRecord = (event: UsageEvent, record: UsageRecord) => {
    isApproximate ||= record.approximate;
    for (const perModel of reportedDeltas(record)) {
      if (!hasTokens(perModel[1])) continue;
      const day = localDay(new Date(event.at));
      addModelDelta(buckets, { record, day }, perModel);
    }
  };

  const countSession = (event: UsageEvent, record: UsageRecord, nativeId: string | undefined) => {
    models.record({
      engine: record.engine,
      projectId: record.projectId,
      conversationId: event.conversationId,
      actorId: event.actorId,
      nativeId: nativeId || record.nativeId,
      model: record.model ?? Object.keys(record.models ?? {})[0],
      effort: record.effort,
      isApproximate: record.approximate,
    });
  };

  return {
    buckets,
    isApproximate: () => isApproximate,
    add(event: UsageEvent) {
      const meta = scope.describe(event);
      const record = toRecord(event, meta);
      if (!record || !scope.includes(record.projectId, event.at)) return;
      addRecord(event, record);
      if (hasTokens(record.delta) || record.models)
        countSession(event, record, meta.nativeId);
    },
  };
}
