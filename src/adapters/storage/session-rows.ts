import { endsWithQuestion } from "../../domain/follow-up";
import { type StoredSession } from "../../ports/persistence";
import { isProcessAlive } from "../process/process-liveness";
import { transcriptActor } from "./message-rows";

const FOLLOW_UP_TAIL_CHARACTERS = 4000;
export type SessionRow = Omit<StoredSession, "holderPid" | "starred" | "archived" | "snoozed" | "snoozedUntil" | "needsFollowUp"> & {
  starred: number;
  archived: number;
  snoozed: number;
  snoozedUntil: string | null;
  lease: string | null;
  folder: string | null;
  rootId: string | null;
  lastMessageId: number | null;
  lastRole: string | null;
  lastText: string | null;
  acknowledgedMessageId: string | null;
};
export const sessionRowsSql = `SELECT c.id,
  json_extract(c.conversation_json,'$.title') AS title,
  json_extract(c.conversation_json,'$.engine') AS engine,
  json_extract(c.conversation_json,'$.createdAt') AS createdAt,
  json_extract(c.conversation_json,'$.workspace.activeRootId') AS rootId,
  f.id AS folder, s.conversation_id IS NOT NULL AS starred, a.conversation_id IS NOT NULL AS archived,
  z.conversation_id IS NOT NULL AS snoozed, z.wake_at AS snoozedUntil, p.value AS lease,
  lm.id AS lastMessageId, lm.role AS lastRole, substr(lm.text,-${FOLLOW_UP_TAIL_CHARACTERS}) AS lastText,
  ack.value AS acknowledgedMessageId
  FROM conversations c
  LEFT JOIN session_folder_items i ON i.conversation_id=c.id
  LEFT JOIN session_folders f ON f.id=i.folder_id AND f.workspace_id=c.workspace_id
  LEFT JOIN session_stars s ON s.conversation_id=c.id
  LEFT JOIN session_archive a ON a.conversation_id=c.id
  LEFT JOIN session_snooze z ON z.conversation_id=c.id AND (z.wake_at IS NULL OR z.wake_at > ?1)
  LEFT JOIN messages lm ON lm.id=(SELECT id FROM messages WHERE conversation_id=c.id AND role IN ('user','assistant') AND ${transcriptActor} ORDER BY id DESC LIMIT 1)
  LEFT JOIN preferences ack ON ack.key='followUpSeen:'||c.id
  LEFT JOIN preferences p ON p.key='lease:'||c.id
  LEFT JOIN session_activity u ON u.conversation_id=c.id
  LEFT JOIN preferences k ON k.key='sessionKeptAt:'||c.id`;

export function readSessionRows(rows: SessionRow[]): StoredSession[] {
  const holderLiveness = new Map<number, boolean>();
  return rows.map(({
    lease, starred, archived, snoozed, snoozedUntil, folder, rootId,
    lastMessageId, lastRole, lastText, acknowledgedMessageId, ...session
  }) => {
    const pid = Number(lease);
    if (pid && pid !== process.pid && !holderLiveness.has(pid))
      holderLiveness.set(pid, isProcessAlive(pid));
    const needsFollowUp = lastRole === "assistant" &&
      String(lastMessageId) !== acknowledgedMessageId &&
      endsWithQuestion(lastText ?? "");
    return {
      ...session,
      folder: folder ?? undefined,
      rootId: rootId ?? undefined,
      starred: !!starred,
      archived: !!archived,
      snoozed: !!snoozed,
      snoozedUntil: snoozedUntil ?? undefined,
      needsFollowUp,
      holderPid: holderLiveness.get(pid) ? pid : undefined,
    };
  });
}
