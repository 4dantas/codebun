import { isDeepStrictEqual } from "node:util";
import type { Actor } from "./actor";
import type { EngineEvent, EngineId, Usage, UsageRecord } from "../domain/types";
import { addReplyUsage } from "./reply-metrics";
import { normalizeUsage } from "../domain/usage";
import { type ActorEventsContext } from "./actor-events";

function sessionUsage(record: UsageRecord, engine: EngineId, nativeId: string | undefined): Usage {
  return {
    ...record.sessionTotal,
    engine,
    model: record.model,
    effort: record.effort,
    nativeId,
    source: record.source,
    cumulative: true,
    estimated: record.approximate,
    contextTokens: record.contextTokens,
    contextWindow: record.contextWindow,
  };
}

const usageStreamKey = (engine: EngineId, sessionIdentity: string) =>
  JSON.stringify([engine, sessionIdentity]);

export function restoreUsage(
  saved: { actorId: string; record: UsageRecord }[],
  main: Actor,
  activeNativeId: string | undefined,
): { usageByActor: Map<string, Usage>; usageStreams: ActorEventsContext["usageStreams"] } {
  const latestByStream: ActorEventsContext["usageStreams"] = new Map();
  for (const entry of saved) {
    const key = usageStreamKey(entry.record.engine, entry.record.nativeId || entry.actorId);
    latestByStream.delete(key);
    latestByStream.set(key, entry);
  }
  const principals = [...latestByStream.values()].filter(
    ({ actorId, record }) => actorId.startsWith("principal:") && record.engine === main.engine,
  );
  const resumedActorId = (
    principals.find(({ record }) => !!activeNativeId && record.nativeId === activeNativeId) ?? principals.at(-1)
  )?.actorId;
  const usageByActor = new Map<string, Usage>();
  const usageStreams: ActorEventsContext["usageStreams"] = new Map();
  for (const [key, { actorId, record }] of latestByStream) {
    const restoredActorId = actorId === resumedActorId ? main.id : actorId;
    usageByActor.set(restoredActorId, sessionUsage(record, record.engine, record.nativeId));
    if (record.nativeId) usageStreams.set(key, { actorId: restoredActorId, record });
  }
  return { usageByActor, usageStreams };
}

export function recordUsage(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: Extract<EngineEvent, { type: "usage" }>,
): void {
  const nativeId = actor.metrics?.nativeId || actor.session?.id || undefined;
  const key = usageStreamKey(actor.engine, nativeId || actor.id);
  const previousUsageStream = coordinator.usageStreams.get(key);
  const previous =
    previousUsageStream?.record ??
    (nativeId
      ? coordinator.store.usageBaseline(
          coordinator.conversation.id,
          actor.id,
          { engine: actor.engine, nativeId, origin: actor.metrics?.origin ?? "" },
        )
      : undefined);
  const record = normalizeUsage(event.usage, previous, {
    engine: actor.engine,
    projectId:
      actor.metrics?.projectId ?? coordinator.conversation.workspace.activeRootId,
    nativeId,
    model: actor.session?.capabilities.selectedModel ?? actor.metrics?.model,
    effort: actor.session?.capabilities.effort ?? actor.metrics?.effort,
  });
  addReplyUsage(actor, record);
  const goal = coordinator.conversation.goal;
  if (coordinator.conversation.mode === "goal" && goal?.status === "active" && goal.budget) {
    const { inputTokens = 0, outputTokens = 0, costUsd } = record.delta;
    goal.tokens = (goal.tokens ?? 0) + inputTokens + outputTokens;
    goal.costUsd = (goal.costUsd ?? 0) + (costUsd ?? 0);
  }
  coordinator.usageStreams.set(key, { actorId: actor.id, record });
  if (nativeId && previousUsageStream && previousUsageStream.actorId !== actor.id) {
    const staleUsage = coordinator.usage.get(previousUsageStream.actorId);
    if (staleUsage?.engine === actor.engine && staleUsage.nativeId === nativeId) {
      coordinator.usage.delete(previousUsageStream.actorId);
      coordinator.usageChanges.mark(previousUsageStream.actorId);
    }
  }
  const usage = sessionUsage(record, actor.engine, nativeId);
  if (!isDeepStrictEqual(coordinator.usage.get(actor.id), usage)) {
    coordinator.usage.set(actor.id, usage);
    coordinator.usageChanges.mark(actor.id);
  }
  if (!previous || Object.keys(record.delta).length || record.models)
    coordinator.store.event(coordinator.conversation.id, actor.id, "usage", record);
  coordinator.notify();
}
