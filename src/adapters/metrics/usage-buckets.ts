import type { EngineId, Usage, UsageRecord } from "../../domain/types";
import { addUsage, normalizeUsage, tokenFields } from "../../domain/usage";
import { localDay } from "../../domain/local-day";
import { compositeKey, type MetricsScope } from "./scope";
import type { MetricsEvent } from "./types";
import type { ModelBucket, UsageBucket } from "../../domain/metrics";

export interface MeteredUsageBucket extends UsageBucket {
  costPartial?: boolean;
}

type UsageEvent = Extract<MetricsEvent, { kind: "usage" }>;

interface SessionSource {
  conversationId: string;
  actorId: string;
  nativeId: string | undefined;
}

const PRINCIPAL_ACTOR_PREFIX = "principal:";

export function modelTally() {
  const buckets = new Map<string, ModelBucket>();
  const sessions = new Map<string, Omit<ModelBucket, "sessions">>();
  const renameSession = (anonymousKey: string, nativeKey: string) => {
    const anonymous = sessions.get(anonymousKey);
    if (!anonymous || sessions.has(nativeKey)) return;
    sessions.delete(anonymousKey);
    sessions.set(nativeKey, anonymous);
  };
  const record = (
    engine: EngineId,
    projectId: string,
    { conversationId, actorId, nativeId }: SessionSource,
    model: string | undefined,
    effort: string | undefined,
    isApproximate: boolean,
  ) => {
    const isPrincipal = actorId.startsWith(PRINCIPAL_ACTOR_PREFIX);
    const anonymousKey = compositeKey(engine, projectId, conversationId, isPrincipal ? PRINCIPAL_ACTOR_PREFIX : actorId);
    const sessionKey = nativeId ? compositeKey(engine, projectId, conversationId, nativeId) : anonymousKey;
    if (isPrincipal && nativeId) renameSession(anonymousKey, sessionKey);
    const known = sessions.get(sessionKey);
    sessions.set(sessionKey, {
      engine,
      projectId,
      model: model ?? known?.model,
      effort: effort ?? known?.effort,
      approximate: isApproximate || !!known?.approximate,
    });
  };
  const summarize = () => {
    const buckets = new Map<string, ModelBucket>();
    for (const session of sessions.values()) {
      const { engine, projectId, model, effort, approximate } = session;
      const key = compositeKey(engine, projectId, model, effort);
      const bucket = buckets.get(key) ?? { engine, projectId, model, effort, sessions: 0, approximate: false };
      bucket.sessions++;
      bucket.approximate ||= approximate;
      buckets.set(key, bucket);
    }
    return [...buckets.values()];
  };
  return { record, summarize };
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
        (event.actorId.startsWith(PRINCIPAL_ACTOR_PREFIX)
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
      const previous = latestRecordByStream.get(streamKey);
      const anonymous =
        !previous && event.actorId.startsWith(PRINCIPAL_ACTOR_PREFIX) && meta.nativeId
          ? latestRecordByStream.get(anonymousKey)
          : undefined;
      record = normalizeUsage(
        legacyUsage,
        previous ?? anonymous,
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
      const day = localDay(new Date(event.at));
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
  };

  const countSession = (event: UsageEvent, record: UsageRecord, nativeId: string | undefined) => {
    const reportedModel = record.model ?? Object.keys(record.models ?? {})[0];
    models.record(
      record.engine,
      record.projectId,
      { ...event, nativeId: nativeId || record.nativeId },
      reportedModel,
      record.effort,
      record.approximate,
    );
  };

  return {
    buckets,
    isApproximate: () => isApproximate,
    add(event: UsageEvent) {
      const meta = scope.describe(event);
      const record = toRecord(event, meta);
      if (!record || !scope.includes(record.projectId, event.at)) return;
      addRecord(event, record);
      if (tokenFields.some((field) => record.delta[field] !== undefined) || record.models)
        countSession(event, record, meta.nativeId);
    },
  };
}
