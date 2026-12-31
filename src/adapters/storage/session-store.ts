import { type StoredSession } from "../../ports/persistence";
import { randomUUID } from "node:crypto";
import { transcriptActor } from "./message-rows";
import { readSessionRows, sessionRowsSql, type SessionRow } from "./session-rows";
import { sessionsChanged } from "./sessions-revision";
import { PreferenceStore } from "./preference-store";

export class SessionStore extends PreferenceStore {
  sessionRows(workspaceId: string, now = new Date()): StoredSession[] {
    return readSessionRows(this.db.query(`${sessionRowsSql}
      WHERE c.workspace_id=?2
      ORDER BY COALESCE(u.last_user_message_at, json_extract(c.conversation_json,'$.createdAt')) DESC, c.rowid DESC
    `).all(now.toISOString(), workspaceId) as SessionRow[]);
  }
  inactiveSessionRows(cutoff: string, now: string): StoredSession[] {
    return readSessionRows(this.db.query(`${sessionRowsSql}
      WHERE s.conversation_id IS NULL AND a.conversation_id IS NULL AND z.conversation_id IS NULL
      AND json_extract(c.conversation_json,'$.createdAt') <= ?2
      AND (u.last_user_message_at IS NULL OR u.last_user_message_at <= ?2)
      AND (k.value IS NULL OR k.value <= ?2)
      AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id=c.id AND recorded_at > ?2)
    `).all(now, cutoff) as SessionRow[]);
  }
  expireSessionSnoozes(now: string) {
    const { changes } = this.db.query("DELETE FROM session_snooze WHERE wake_at <= ?").run(now);
    if (changes) sessionsChanged();
    return changes > 0;
  }
  writeSessionChanges<Change>(write: () => Change): Change {
    return this.db.transaction(write).immediate();
  }
  sessionsVersion(workspaceId: string): number {
    const row = this.db.query("SELECT revision FROM session_revisions WHERE workspace_id=?").get(workspaceId) as { revision: number } | null;
    return row?.revision ?? 0;
  }
  folders(workspaceId: string) {
    return this.db.query("SELECT id,name FROM session_folders WHERE workspace_id=? ORDER BY rowid").all(workspaceId) as { id: string; name: string }[];
  }
  folderOf(workspaceId: string): Map<string, string> {
    const rows = this.db
      .query("SELECT conversation_id AS conversationId, folder_id AS folderId FROM session_folder_items WHERE folder_id IN (SELECT id FROM session_folders WHERE workspace_id=?)")
      .all(workspaceId) as { conversationId: string; folderId: string }[];
    return new Map(rows.map(({ conversationId, folderId }) => [conversationId, folderId]));
  }
  createFolder(workspaceId: string, name: string) {
    const id = randomUUID();
    this.db.query("INSERT INTO session_folders VALUES(?,?,?)").run(id, workspaceId, name);
    return id;
  }
  renameFolder(id: string, name: string) {
    this.db.query("UPDATE session_folders SET name=? WHERE id=?").run(name, id);
  }
  deleteFolder(id: string) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM session_folder_items WHERE folder_id=?").run(id);
      this.db.query("DELETE FROM session_folders WHERE id=?").run(id);
    }).immediate();
    sessionsChanged();
  }
  moveSession(conversationId: string, folderId: string | null) {
    if (folderId === null) this.db.query("DELETE FROM session_folder_items WHERE conversation_id=?").run(conversationId);
    else this.db.query("INSERT OR REPLACE INTO session_folder_items VALUES(?,?)").run(conversationId, folderId);
    sessionsChanged();
  }
  starredIds(workspaceId: string): Set<string> {
    const rows = this.db
      .query("SELECT s.conversation_id AS id FROM session_stars s JOIN conversations c ON c.id=s.conversation_id WHERE c.workspace_id=?")
      .all(workspaceId) as { id: string }[];
    return new Set(rows.map((row) => row.id));
  }
  setSessionStar(conversationId: string, starred: boolean) {
    if (starred)
      this.db
        .query("INSERT OR REPLACE INTO session_stars VALUES(?,?)")
        .run(conversationId, new Date().toISOString());
    else this.db.query("DELETE FROM session_stars WHERE conversation_id=?").run(conversationId);
    sessionsChanged();
  }
  setSessionArchived(conversationId: string, archived: boolean, now = new Date().toISOString()) {
    if (archived)
      this.db
        .query("INSERT OR REPLACE INTO session_archive VALUES(?,?)")
        .run(conversationId, now);
    else {
      this.db.query("DELETE FROM session_archive WHERE conversation_id=?").run(conversationId);
      this.setPreference(`sessionKeptAt:${conversationId}`, now);
    }
    sessionsChanged();
  }
  setSessionSnoozed(conversationId: string, snoozed: boolean, wakeAt?: string) {
    if (snoozed)
      this.db
        .query("INSERT OR REPLACE INTO session_snooze(conversation_id,created_at,wake_at) VALUES(?,?,?)")
        .run(conversationId, new Date().toISOString(), wakeAt ?? null);
    else this.db.query("DELETE FROM session_snooze WHERE conversation_id=?").run(conversationId);
    sessionsChanged();
  }
  acknowledgeFollowUp(conversationId: string) {
    const last = this.db
      .query(`SELECT id FROM messages WHERE conversation_id=? AND role IN ('user','assistant') AND ${transcriptActor} ORDER BY id DESC LIMIT 1`)
      .get(conversationId) as { id: number } | null;
    if (last) this.setPreference(`followUpSeen:${conversationId}`, String(last.id));
    sessionsChanged();
  }
  isSessionArchived(conversationId: string) {
    return !!this.db.query("SELECT 1 FROM session_archive WHERE conversation_id=?").get(conversationId);
  }
  pendingSessionIds(): Set<string> {
    const rows = this.db.query(`
      WITH candidates AS (
        SELECT conversation_id, task_json,
          json_extract(task_json, '$.state') AS state,
          json_extract(task_json, '$.review') IS NOT NULL AS reviewing,
          COALESCE(json_extract(task_json, '$.discarded'), 0) = 0
            AND json_extract(task_json, '$.escalatedTo') IS NULL AS kept,
          row_number() OVER (
            PARTITION BY conversation_id, json_extract(task_json, '$.rootId'),
              json_extract(task_json, '$.review.reviewTarget')
            ORDER BY json_extract(task_json, '$.createdAt') DESC, rowid
          ) AS recency
        FROM tasks
      )
      SELECT DISTINCT conversation_id AS id FROM candidates
      WHERE kept AND CASE WHEN reviewing THEN recency = 1 AND (state IN ('failed','unknown') OR EXISTS (
            SELECT 1 FROM json_each(task_json, '$.review.findings')
            WHERE json_extract(value, '$.state') IN ('open','fixing')))
        ELSE state IN ('waiting','unknown','failed')
          OR json_extract(task_json, '$.outcome.verdict') = 'failure'
          OR (state IN ('completed','cancelled')
            AND json_extract(task_json, '$.changeSet.status') IN ('pending','conflict'))
        END
      UNION SELECT id FROM conversations WHERE json_extract(conversation_json, '$.goal.status') = 'blocked'
      UNION SELECT conversation_id FROM pending_permissions
    `).all() as {id:string}[];
    return new Set(rows.map(row => row.id));
  }
}
