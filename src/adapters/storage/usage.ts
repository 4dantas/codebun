import type { UsageSource } from "../../ports/persistence";
import type { Database } from "bun:sqlite";
import type { Usage, UsageRecord } from "../../domain/types";

export function usageBaseline(
  database: Database,
  conversationId: string,
  actorId: string,
  { engine, nativeId, origin }: UsageSource,
) {
  const usageEvent = database
    .query(
      `SELECT u.payload_json FROM events u
    LEFT JOIN events s ON s.id=(SELECT MAX(id) FROM events WHERE conversation_id=u.conversation_id AND actor_id=u.actor_id AND kind='session' AND id<u.id)
    WHERE u.conversation_id=? AND u.kind='usage' AND (json_extract(u.payload_json,'$.version')=2 OR json_extract(u.payload_json,'$.cumulative')=1) AND (
      (json_extract(u.payload_json,'$.engine')=? AND json_extract(u.payload_json,'$.nativeId')=?) OR (u.actor_id=? AND json_extract(u.payload_json,'$.nativeId') IS NULL) OR
      (json_extract(u.payload_json,'$.version') IS NULL AND json_extract(s.payload_json,'$.engine')=? AND
        (json_extract(s.payload_json,'$.id')=? OR (u.actor_id LIKE 'principal:%' AND COALESCE(json_extract(s.payload_json,'$.id'),'')='' AND json_extract(s.payload_json,'$.origin')=?))))
    ORDER BY u.id DESC LIMIT 1`,
    )
    .get(
      conversationId,
      engine,
      nativeId,
      actorId,
      engine,
      nativeId,
      origin,
    ) as { payload_json: string } | null;
  if (!usageEvent) return undefined;
  const usage = JSON.parse(usageEvent.payload_json) as UsageRecord | Usage;
  if ("version" in usage) return usage;
  if (!usage.cumulative) return undefined;
  return { sessionTotal: usage, approximate: true };
}
