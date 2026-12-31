import type { EngineId } from "../../domain/types";
import { compositeKey } from "./scope";
import type { ModelBucket } from "../../domain/metrics";

export const PRINCIPAL_ACTOR_PREFIX = "principal:";

export interface ModelSighting {
  engine: EngineId;
  projectId: string;
  conversationId: string;
  actorId: string;
  nativeId: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  isApproximate: boolean;
}

export function modelTally() {
  const sessions = new Map<string, Omit<ModelBucket, "sessions">>();
  const renameSession = (anonymousKey: string, nativeKey: string) => {
    const anonymous = sessions.get(anonymousKey);
    if (!anonymous || sessions.has(nativeKey)) return;
    sessions.delete(anonymousKey);
    sessions.set(nativeKey, anonymous);
  };
  const record = (sighting: ModelSighting) => {
    const { engine, projectId, conversationId, actorId, nativeId } = sighting;
    const isPrincipal = actorId.startsWith(PRINCIPAL_ACTOR_PREFIX);
    const anonymousKey = compositeKey(engine, projectId, conversationId, isPrincipal ? PRINCIPAL_ACTOR_PREFIX : actorId);
    const sessionKey = nativeId ? compositeKey(engine, projectId, conversationId, nativeId) : anonymousKey;
    if (isPrincipal && nativeId) renameSession(anonymousKey, sessionKey);
    const known = sessions.get(sessionKey);
    sessions.set(sessionKey, {
      engine,
      projectId,
      model: sighting.model ?? known?.model,
      effort: sighting.effort ?? known?.effort,
      approximate: sighting.isApproximate || !!known?.approximate,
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
