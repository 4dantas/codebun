import type { EngineId, Usage, UsageRecord } from "../../domain/types";
import { addUsage, normalizeUsage, tokenFields } from "../../domain/usage";
import { compositeKey, type MetricsScope } from "./scope";
import type { MetricsEvent } from "./types";
import type { ModelBucket, UsageBucket } from "../../domain/metrics";

export interface MeteredUsageBucket extends UsageBucket {
  costPartial?: boolean;
}

type UsageEvent = Extract<MetricsEvent, { kind: "usage" }>;

export function modelTally() {
  const buckets = new Map<string, ModelBucket>();
  const countedSessions = new Set<string>();
  const record = (
    engine: EngineId,
    projectId: string,
    nativeId: string,
    model: string | undefined,
    effort: string | undefined,
    isApproximate: boolean,
  ) => {
    const key = compositeKey(engine, projectId, model, effort);
    const sessionKey = compositeKey(key, nativeId);
    if (countedSessions.has(sessionKey)) return;
    countedSessions.add(sessionKey);
    const bucket = buckets.get(key) ?? {
      engine,
      projectId,
      model,
      effort,
      sessions: 0,
      approximate: false,
    };
    bucket.sessions++;
    bucket.approximate ||= isApproximate;
    buckets.set(key, bucket);
  };
  return { buckets, record };
}

export type ModelTally = ReturnType<typeof modelTally>;

export function usageTally(scope: MetricsScope, models: ModelTally) {
  const buckets = new Map<string, MeteredUsageBucket>();
  const latestRecordByStream = new Map<string, UsageRecord>();
  let isApproximate = false;

  const toRecord = (
    event: UsageEvent,
    meta: ReturnType<MetricsScope["describe"]>,
  ): UsageRecord | undefined => {
    const streamKey = compositeKey(
      event.conversationId,
      meta.engine,
      meta.nativeId ||
        (event.actorId.startsWith("principal:")
          ? `principal:${meta.projectId}`
          : event.actorId),
    );
    let record: UsageRecord;
    if ("version" in event.data) record = event.data as UsageRecord;
    else {
      if (!meta.engine) return;
      const reported = event.data as Usage;
      const legacyUsage =
        meta.engine === "antigravity"
          ? {
              contextTokens: reported.inputTokens,
              source: "estimated" as const,
            }
          : reported;
      const anonymousKey = compositeKey(
        event.conversationId,
        meta.engine,
        `principal:${meta.projectId}`,
      );
      const anonymous =
        event.actorId.startsWith("principal:") && meta.nativeId
          ? latestRecordByStream.get(anonymousKey)
          : undefined;
      record = normalizeUsage(
        legacyUsage,
        latestRecordByStream.get(streamKey) ?? anonymous,
        { ...meta, engine: meta.engine },
      );
      if (anonymous) latestRecordByStream.delete(anonymousKey);
      record.approximate = true;
    }
    latestRecordByStream.set(streamKey, record);
    return record;
  };

  const addRecord = (event: UsageEvent, record: UsageRecord) => {
    isApproximate ||= record.approximate;
    const perModel =
      record.models && Object.keys(record.models).length
        ? Object.entries(record.models)
        : [[record.model, record.delta] as const];
    for (const [model, delta] of perModel) {
      if (!tokenFields.some((field) => delta[field] !== undefined)) continue;
      const day = event.at.slice(0, 10);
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
      models.record(
        record.engine,
        record.projectId,
        compositeKey(event.conversationId, record.nativeId || event.actorId),
        model,
        record.effort,
        record.approximate,
      );
    }
  };

  return {
    buckets,
    isApproximate: () => isApproximate,
    add(event: UsageEvent) {
      const record = toRecord(event, scope.describe(event));
      if (record && scope.includes(record.projectId, event.at))
        addRecord(event, record);
    },
  };
}
