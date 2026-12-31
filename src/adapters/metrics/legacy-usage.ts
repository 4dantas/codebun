import type { Usage, UsageRecord } from "../../domain/types";
import { normalizeUsage } from "../../domain/usage";
import { compositeKey, type MetricsScope } from "./scope";
import type { MetricsEvent } from "./types";
import { PRINCIPAL_ACTOR_PREFIX } from "./model-tally";

export type UsageEvent = Extract<MetricsEvent, { kind: "usage" }>;

type SessionMeta = ReturnType<MetricsScope["describe"]>;

function usageStreamKey(event: UsageEvent, meta: SessionMeta) {
  return compositeKey(
    event.conversationId,
    meta.engine,
    meta.nativeId ||
      (event.actorId.startsWith(PRINCIPAL_ACTOR_PREFIX)
        ? `principal:${meta.projectId}`
        : event.actorId),
  );
}

function legacyRecord(
  latestRecordByStream: Map<string, UsageRecord>,
  event: UsageEvent,
  meta: SessionMeta,
): UsageRecord | undefined {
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
  const previous = latestRecordByStream.get(usageStreamKey(event, meta));
  const isAdoptable =
    !previous && event.actorId.startsWith(PRINCIPAL_ACTOR_PREFIX) && meta.nativeId;
  const anonymous = isAdoptable
    ? latestRecordByStream.get(anonymousKey)
    : undefined;
  const record = normalizeUsage(legacyUsage, previous ?? anonymous, {
    ...meta,
    engine: meta.engine,
  });
  if (anonymous) latestRecordByStream.delete(anonymousKey);
  record.approximate = true;
  return record;
}

export function usageRecords() {
  const latestRecordByStream = new Map<string, UsageRecord>();
  return (event: UsageEvent, meta: SessionMeta): UsageRecord | undefined => {
    const record =
      "version" in event.data
        ? (event.data as UsageRecord)
        : legacyRecord(latestRecordByStream, event, meta);
    if (record) latestRecordByStream.set(usageStreamKey(event, meta), record);
    return record;
  };
}
