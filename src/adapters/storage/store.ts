import type { SentPrompt } from "../../domain/message-mentions";
import type { ReplyMeasurement } from "../../domain/reply-metrics";
import { endsWithQuestion } from "../../domain/follow-up";
import type { StoredSession } from "../../ports/persistence";
export type { StoredSession } from "../../ports/persistence";
import type { ConversationStore, Preferences, PrincipalSwitchRecord, TaskStore } from "../../ports/persistence";
import { isProcessAlive } from "../process/process-liveness";
import { usageBaseline } from "./usage";
import { trimToolDetail } from "./tool-detail";
import { enableWriteAheadLog, installSchema, isCurrentSchema, settledDeliveryCondition, SQLITE_BUSY_TIMEOUT_MS } from "./schema";
import { t } from "../../i18n/core";
import { Database, SQLiteError } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDirectory } from "./state-directory";
import type {
  Conversation,
  Message,
  Task,
  Permission,
  EngineId,
  EventData,
  EventKind,
  SavedWorkspaceFolder,
  UsageRecord,
  Workspace,
} from "../../domain/types";
import { settledStates } from "../../domain/types";
import { agentName, normalizeAgentName } from "../../domain/agent-identity";
import type { StoredDelivery } from "../../domain/models/outcomes";
import { DeliveryUsage, readStoredDelivery, storedDeliveryPaths, type StoredDeliveryRow } from "./stored-delivery";
export { stateDirectory };
export { isProcessAlive };
let sessionsRevision = 0;
export const sessionsChanged = () => void sessionsRevision++;
export const sessionsRevisionNow = () => sessionsRevision;
const messageColumns =
  "SELECT id,conversation_id AS conversationId,actor_id AS actorId,role,text,engine,sender,mention_ranges AS ranges,recorded_at AS recordedAt FROM messages";
const transcriptActor = "actor_id NOT LIKE 'call:%' AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=messages.actor_id AND conversation_id=messages.conversation_id)";
const messageMatches = "role NOT IN ('reasoning','activity') AND instr(lower(text), lower(?2))>0";
const RECENT_DELIVERY_LIMIT = 600;
const PROMPT_HISTORY_CHARACTERS = 2048;
const MESSAGE_TOUCH_CAPACITY = 4096;
const FOLLOW_UP_TAIL_CHARACTERS = 4000;
type MessageRow = Omit<Message, "sender"> & { sender: string | null };
function readMessage<T extends { sender: string | null; ranges?: string | null }>(row: T) {
  const { sender, ranges, ...fields } = row;
  const message = ranges ? { ...fields, mentionRanges: JSON.parse(ranges) as SentPrompt["mentionRanges"] } : fields;
  return sender ? { ...message, sender: JSON.parse(sender) as NonNullable<Message["sender"]> } : message;
}
type SessionRow = Omit<StoredSession, "holderPid" | "starred" | "archived" | "snoozed" | "snoozedUntil" | "needsFollowUp"> & {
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
const sessionRowsSql = `SELECT c.id,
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

function readSessionRows(rows: SessionRow[]): StoredSession[] {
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

export class Store implements ConversationStore, TaskStore, Preferences {
  readonly db: Database;
  constructor(readonly path = join(stateDirectory(), "codebun.db")) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true });
    try {
      chmodSync(path, 0o600);
      this.db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA foreign_keys=ON;`);
      const hasCurrentSchema = isCurrentSchema(this.db);
      enableWriteAheadLog(this.db);
      if (!hasCurrentSchema) installSchema(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  saveConversation(conversation: Conversation) {
    this.db
      .query("INSERT OR REPLACE INTO conversations VALUES(?,?,?)")
      .run(conversation.id, conversation.workspace.id, JSON.stringify(conversation));
    sessionsChanged();
  }
  saveConversationSettings(
    conversation: Conversation,
    preferences: Readonly<Record<string, string>>,
    principalSwitch?: PrincipalSwitchRecord,
  ) {
    this.db.transaction(() => {
      this.saveConversation(conversation);
      for (const [key, value] of Object.entries(preferences)) this.setPreference(key, value);
      if (principalSwitch)
        this.event(conversation.id, principalSwitch.actorId, "switch", principalSwitch.event);
    })();
  }

  comparePreference(key: string, expected: string | undefined, value: string, related: Readonly<Record<string, string>>, enabledKey: string) {
    return this.db.transaction(() => {
      if (this.preference(enabledKey) === "0" || this.preference(key) !== expected) return false;
      this.setPreference(key, value);
      for (const [name, text] of Object.entries(related)) this.setPreference(name, text);
      return true;
    }).immediate();
  }
  allConversations(): Conversation[] {
    return (
      this.db.query("SELECT conversation_json FROM conversations").all() as { conversation_json: string }[]
    ).map(({ conversation_json: serialized }) => JSON.parse(serialized));
  }
  conversations(workspaceId: string): Conversation[] {
    return (
      this.db
        .query(
          "SELECT conversation_json FROM conversations WHERE workspace_id=? ORDER BY rowid DESC",
        )
        .all(workspaceId) as { conversation_json: string }[]
    ).map(({ conversation_json: serialized }) => JSON.parse(serialized));
  }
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

  moveConversationToWorkspace(conversation: Conversation, workspace: Workspace) {
    this.writeSessionChanges(() => {
      this.moveSession(conversation.id, null);
      this.db.query("DELETE FROM native_sessions WHERE conversation_id=?").run(conversation.id);
      this.db.query("UPDATE conversations SET workspace_id=?, conversation_json=? WHERE id=?")
        .run(workspace.id, JSON.stringify({ ...conversation, workspace }), conversation.id);
    });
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
  deleteConversation(id: string) {
    this.db.transaction(() => {
      for (const table of ["messages", "tasks", "native_sessions", "events", "pending_permissions", "session_stars", "session_folder_items", "session_archive", "session_snooze", "session_activity"])
        this.db.query(`DELETE FROM ${table} WHERE conversation_id=?`).run(id);
      this.db.query("DELETE FROM operations WHERE id=?").run(`principal:${id}`);
      this.db.query("DELETE FROM preferences WHERE instr(':' || key || ':', ':' || ? || ':') > 0").run(id);
      this.db.query("DELETE FROM conversations WHERE id=?").run(id);
    }).immediate();
    sessionsChanged();
  }
  conversation(id: string): Conversation | undefined {
    const row = this.db
      .query("SELECT conversation_json FROM conversations WHERE id=?")
      .get(id) as { conversation_json: string } | null;
    return row ? JSON.parse(row.conversation_json) : undefined;
  }
  writes = 0;
  private touchedMessageIds = new Float64Array(MESSAGE_TOUCH_CAPACITY);
  private recordMessageWrite(messageId: number) {
    this.touchedMessageIds[++this.writes % MESSAGE_TOUCH_CAPACITY] = messageId;
  }
  touchedSince(since: number): number[] | undefined {
    if (this.writes - since > MESSAGE_TOUCH_CAPACITY) return undefined;
    const ids = new Set<number>();
    for (let write = since + 1; write <= this.writes; write++) ids.add(this.touchedMessageIds[write % MESSAGE_TOUCH_CAPACITY]!);
    return [...ids];
  }
  addMessage(
    conversationId: string,
    actorId: string,
    role: Message["role"],
    content: string | SentPrompt,
    engine?: EngineId,
    sender?: Message["sender"],
  ): number {
    const { text, mentionRanges } = typeof content === "string" ? { text: content } : content;
    const id = Number(
      this.db
        .query(
          "INSERT INTO messages(conversation_id,actor_id,role,text,engine,sender,mention_ranges,recorded_at) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          conversationId,
          actorId,
          role,
          text,
          engine || null,
          sender ? JSON.stringify(sender) : null,
          mentionRanges ? JSON.stringify(mentionRanges) : null,
          new Date().toISOString(),
        ).lastInsertRowid,
    );
    this.recordMessageWrite(id);
    if (role === "user") sessionsChanged();
    return id;
  }
  recordReplyMetrics({ conversationId, actorId, afterMessageId, reply }: ReplyMeasurement) {
    const updated = this.db.query(
      `UPDATE messages SET sender=json_set(sender, '$.reply', json(?1))
       WHERE id=(SELECT id FROM messages
                 WHERE conversation_id=?2 AND actor_id=?3 AND id>?4 AND role='assistant'
                   AND json_extract(sender, '$.id')=actor_id
                 ORDER BY id DESC LIMIT 1)
       RETURNING id`,
    ).get(JSON.stringify(reply), conversationId, actorId, afterMessageId) as { id: number } | null;
    if (updated) this.recordMessageWrite(updated.id);
  }
  updateMessage(id: number, text: string) {
    this.db.query("UPDATE messages SET text=? WHERE id=?").run(text, id);
    this.recordMessageWrite(id);
  }
  tryWrite(write: () => void): boolean {
    let hasWriterLock = false;
    this.db.exec("PRAGMA busy_timeout=0");
    try {
      this.db.transaction(() => {
        hasWriterLock = true;
        this.db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS}`);
        write();
      }).immediate();
      return true;
    } catch (error) {
      if (!hasWriterLock && error instanceof SQLiteError && error.code === "SQLITE_BUSY")
        return false;
      throw error;
    } finally {
      if (!hasWriterLock) this.db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS}`);
    }
  }

  flushMessages(rows: { id: number; text: string }[], waitForWriter: boolean): boolean {
    if (!rows.length) return true;
    const update = this.db.query("UPDATE messages SET text=? WHERE id=?");
    const write = () => {
      for (const row of rows) update.run(row.text, row.id);
    };
    if (waitForWriter) this.db.transaction(write).immediate();
    else if (!this.tryWrite(write)) return false;
    for (const row of rows) this.recordMessageWrite(row.id);
    return true;
  }
  messages(
    conversationId: string,
    limit = 300,
    before = Number.MAX_SAFE_INTEGER,
    actorId?: string,
    excludeCalls = false,
  ): Message[] {
    return (
      this.db
        .query(
          `${messageColumns} WHERE conversation_id=? AND id<? AND (? IS NULL OR actor_id=?)${excludeCalls ? " AND actor_id NOT LIKE 'call:%'" : ""} ORDER BY id DESC LIMIT ?`,
        )
        .all(
          conversationId,
          before,
          actorId ?? null,
          actorId ?? null,
          limit,
        ) as MessageRow[]
    ).reverse().map(readMessage);
  }
  transcript(conversationId: string, limit = 300): Message[] {
    return (
      this.db
        .query(
          `${messageColumns} WHERE conversation_id=? AND ${transcriptActor} ORDER BY id DESC LIMIT ?`,
        )
        .all(conversationId, limit) as MessageRow[]
    ).reverse().map(readMessage);
  }
  transcriptStart(conversationId: string, limit = 300): number | undefined {
    return (
      this.db
        .query(
          `SELECT MIN(id) AS id FROM (SELECT id FROM messages WHERE conversation_id=? AND ${transcriptActor} ORDER BY id DESC LIMIT ?)`,
        )
        .get(conversationId, limit) as { id: number | null }
    ).id ?? undefined;
  }
  transcriptRows(conversationId: string, ids: number[]): Message[] {
    if (!ids.length) return [];
    return (
      this.db
        .query(
          `${messageColumns} WHERE id IN (${ids.map(() => "?").join(",")}) AND conversation_id=? AND ${transcriptActor} ORDER BY id`,
        )
        .all(...ids, conversationId) as MessageRow[]
    ).map(readMessage);
  }
  firstUserMessage(conversationId: string) {
    return this.db.query<{ text: string }, [string]>(
      "SELECT text FROM messages WHERE conversation_id=? AND role='user' AND actor_id NOT LIKE 'call:%' ORDER BY id LIMIT 1",
    ).get(conversationId)?.text;
  }

  assistantTextsAfter(conversationId: string, actorId: string, after: number) {
    return this.db.query<{ text: string }, [string, string, number]>(
      "SELECT text FROM messages WHERE conversation_id=? AND actor_id=? AND role='assistant' AND (sender IS NULL OR json_extract(sender,'$.id')=actor_id) AND id>? ORDER BY id",
    ).all(conversationId, actorId, after).map(({ text }) => text);
  }

  usageBaseline(conversationId: string, actorId: string, engine: string, nativeId: string, origin: string) {
    return usageBaseline(this.db, conversationId, actorId, engine, nativeId, origin);
  }

  promptMessages(limit: number, workspaceIds?: string[]) {
    const prompts = this.db.query(`
      SELECT substr(messages.text,1,?1) AS text, messages.conversation_id AS conversationId,
        json_extract(mention_ranges,'$[0].start') AS firstMention,
        json_extract(conversations.conversation_json,'$.workspace.activeRootId') AS rootId
      FROM messages JOIN conversations ON conversations.id=messages.conversation_id
      WHERE messages.role='user' AND ${transcriptActor}
        AND (?3 IS NULL OR conversations.workspace_id IN (SELECT value FROM json_each(?3)))
      ORDER BY messages.id DESC LIMIT ?2
    `).all(PROMPT_HISTORY_CHARACTERS, limit, workspaceIds ? JSON.stringify(workspaceIds) : null) as {
      text: string;
      conversationId: string;
      rootId: string | null;
      firstMention: number | null;
    }[];
    return prompts.map(({ text, firstMention, ...scope }) => ({
      ...scope,
      text: firstMention === null ? text : text.slice(0, firstMention),
    }));
  }
  userMessages(limit = 1000, workspaceIds?: string[]): string[] {
    return (
      this.db
        .query(
          `SELECT text FROM messages
           WHERE role='user' AND actor_id NOT IN (SELECT id FROM tasks) AND actor_id NOT LIKE 'call:%'
             AND (?2 IS NULL OR conversation_id IN (
               SELECT id FROM conversations WHERE workspace_id IN (SELECT value FROM json_each(?2))
             ))
           ORDER BY id DESC LIMIT ?1`,
        )
        .all(limit, workspaceIds ? JSON.stringify(workspaceIds) : null) as { text: string }[]
    ).map((row) => row.text);
  }
  search(
    conversationId: string,
    text: string,
    actorId?: string,
  ): Pick<Message, "id" | "actorId" | "role" | "text" | "sender">[] {
    const rows = this.db
      .query(
        `SELECT id,actor_id AS actorId,role,text,sender FROM messages WHERE conversation_id=?1 AND ${messageMatches} AND (?3 IS NULL OR actor_id=?3) ORDER BY id DESC LIMIT 20`,
      )
      .all(conversationId, text, actorId || null) as (Pick<Message, "id" | "actorId" | "role" | "text"> & { sender: string | null })[];
    return rows.map(readMessage);
  }
  searchConversations(workspaceIds: string | string[], text: string) {
    return this.db
      .query(
        `SELECT id, json_extract(conversation_json,'$.title') AS title, json_extract(conversation_json,'$.createdAt') AS createdAt,
          (SELECT text FROM messages WHERE conversation_id=conversations.id AND ${messageMatches} ORDER BY id DESC LIMIT 1) AS text
        FROM conversations WHERE workspace_id IN (SELECT value FROM json_each(?1)) ORDER BY rowid DESC`,
      )
      .iterate(JSON.stringify(Array.isArray(workspaceIds) ? workspaceIds : [workspaceIds]), text) as Iterable<{ id: string; title: string; createdAt: string; text: string | null }>;
  }
  saveTask(task: Task) {
    const serializedTask = JSON.stringify({ ...task, name: normalizeAgentName(task.name) ?? agentName(task) });
    this.db
      .query("INSERT OR REPLACE INTO tasks VALUES(?,?,?)")
      .run(task.id, task.conversationId, serializedTask);
    return JSON.parse(serializedTask) as Task;
  }
  tasksInWorktree(path: string) {
    return this.db.query<{ task_json: string }, [string]>(
      "SELECT task_json FROM tasks WHERE json_extract(task_json, '$.changeSet.worktree') = ?",
    ).all(path).flatMap(({ task_json: serializedTask }) => {
      try { return [JSON.parse(serializedTask) as Task]; }
      catch { return []; }
    });
  }

  workspaceFolderPaths(): string[] {
    return this.db.query<{ path: string }, []>(`
      SELECT DISTINCT json_extract(folder.value,'$.path') AS path
      FROM conversations, json_each(json_extract(conversation_json,'$.workspace.folders')) AS folder
      WHERE json_extract(folder.value,'$.path') IS NOT NULL
    `).all().map((row) => row.path);
  }

  worktreeTasks(ids: string[]) {
    return this.db.query<{
      id: string;
      path: string;
      repository: string;
      state: Task["state"];
      completedAt: string | null;
      updatedAt: string;
      unreviewed: number;
    }, [string]>(`
      SELECT json_extract(task_json,'$.changeSet.id') AS id,
             json_extract(task_json,'$.changeSet.worktree') AS path,
             json_extract(task_json,'$.changeSet.repository') AS repository,
             json_extract(task_json,'$.state') AS state,
             json_extract(task_json,'$.completedAt') AS completedAt,
             json_extract(task_json,'$.updatedAt') AS updatedAt,
             json_extract(task_json,'$.changeSet.status') IS NOT 'applied'
               AND json_extract(task_json,'$.changeSet.status') IS NOT 'discarded'
               AND json_extract(task_json,'$.changeSet.patch') IS NOT '' AS unreviewed
      FROM tasks
      WHERE json_extract(task_json,'$.changeSet.id') IN (SELECT value FROM json_each(?))
        AND json_extract(task_json,'$.changeSet.worktree') IS NOT NULL
    `).all(JSON.stringify(ids));
  }
  private deliveryUsage?: DeliveryUsage;
  settledDeliveries(): StoredDelivery[] {
    const rows = this.db.query<StoredDeliveryRow, [number]>(`
      SELECT id, json_extract(task_json,${storedDeliveryPaths}) AS fields
      FROM tasks WHERE rowid IN (
        SELECT rowid FROM tasks INDEXED BY tasks_settled_deliveries
        WHERE ${settledDeliveryCondition} ORDER BY rowid DESC LIMIT ?)
    `).all(RECENT_DELIVERY_LIMIT);
    const deliveries = rows.flatMap(readStoredDelivery);
    this.deliveryUsage ??= new DeliveryUsage(this.db);
    const usageByTask = this.deliveryUsage.read(deliveries.map(({ id }) => id));
    return deliveries.map((delivery) => ({ ...delivery, usageByModel: usageByTask.get(delivery.id) }));
  }
  attachmentCitations(): string[] {
    return this.db
      .query<{ citation: string }, []>(
        `SELECT text AS citation FROM messages WHERE instr(text,'clipboard/')>0
         UNION ALL SELECT value FROM preferences
           WHERE instr(value,'clipboard/')>0
             AND (key LIKE 'draft:%' OR key LIKE 'attachments:%' OR key LIKE 'queue:%')
             AND substr(key, instr(key,':')+1) IN (SELECT id FROM conversations)`,
      )
      .all()
      .map(({ citation }) => citation);
  }
  latestUsageRecords(conversationId: string): { actorId: string; record: UsageRecord }[] {
    return this.db
      .query<{ actorId: string; payload_json: string }, [string]>(
        `SELECT actor_id AS actorId, payload_json FROM events WHERE id IN (
           SELECT max(id) FROM events
           WHERE conversation_id=? AND kind='usage' AND json_extract(payload_json,'$.version') IS NOT NULL
           GROUP BY actor_id
         ) ORDER BY id`,
      )
      .all(conversationId)
      .map(({ actorId, payload_json: serialized }) => ({ actorId, record: JSON.parse(serialized) }));
  }
  toolEvents(conversationId: string, actorId: string): EventData["tool"][] {
    return (
      this.db
        .query("SELECT json_remove(payload_json,'$.detail') AS payload_json FROM events WHERE conversation_id=? AND kind='tool' AND actor_id=? ORDER BY id")
        .all(conversationId, actorId) as { payload_json: string }[]
    ).map(({ payload_json: serialized }) => JSON.parse(serialized));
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

  tasks(conversationId: string): Task[] {
    return (
      this.db
        .query("SELECT task_json FROM tasks WHERE conversation_id=? ORDER BY rowid")
        .all(conversationId) as { task_json: string }[]
    ).map(({ task_json: serializedTask }) => {
      const task: Task = JSON.parse(serializedTask);
      return { ...task, name: normalizeAgentName(task.name) ?? agentName(task) };
    });
  }
  inspectTasks(conversationId: string, summary = false, taskId?: string) {
    const taskProjection = summary
      ? `json_remove(task_json, '$.prompt', '$.result', '$.outcome', '$.changeSet.patch',
          '$.changeSet.setupLog', '$.changeSet.worktreeFinishLog', '$.changeSet.finishLog',
          '$.review.findings', '$.error')`
      : "task_json";
    const summaryColumns = summary
      ? `, (SELECT count(*) FROM json_each(task_json,'$.review.findings')
             WHERE json_extract(value,'$.state')='open') AS open,
            substr(json_extract(task_json,'$.error'),1,400) AS error`
      : "";
    const rows = this.db.query<{ task_json: string; open?: number; error?: string }, [string, ...string[]]>(
      `SELECT ${taskProjection} AS task_json${summaryColumns} FROM tasks WHERE conversation_id=? ${taskId ? "AND id=?" : ""} ORDER BY rowid`,
    ).all(conversationId, ...(taskId ? [taskId] : []));
    return rows.map(({ task_json: serializedTask, open, error }) => ({
      task: { ...JSON.parse(serializedTask) as Task, ...(error ? { error } : {}) },
      open,
    }));
  }

  event<K extends EventKind>(conversationId: string, actorId: string, kind: K, eventData: EventData[K]) {
    const toolEvent = kind === "tool" ? eventData as EventData["tool"] : undefined;
    const detail = toolEvent && trimToolDetail(toolEvent.detail);
    this.db
      .query(
        "INSERT INTO events(conversation_id,actor_id,kind,payload_json,recorded_at) VALUES(?,?,?,?,?)",
      )
      .run(conversationId, actorId, kind, JSON.stringify(toolEvent && detail !== toolEvent.detail ? { ...toolEvent, detail } : eventData), new Date().toISOString());
  }
  native(conversationId: string, actorId: string, engine: EngineId) {
    return this.db
      .query(
        "SELECT native_id AS id,cursor,cwd FROM native_sessions WHERE conversation_id=? AND actor_id=? AND engine=?",
      )
      .get(conversationId, actorId, engine) as {
      id: string;
      cursor: number;
      cwd: string;
    } | null;
  }
  saveNative(
    conversationId: string,
    actorId: string,
    engine: EngineId,
    nativeId: string,
    cwd: string,
    cursor = 0,
  ) {
    this.db
      .query("INSERT OR REPLACE INTO native_sessions VALUES(?,?,?,?,?,?)")
      .run(conversationId, actorId, engine, nativeId, cursor, cwd);
  }
  pending(conversationId: string, permission: Permission) {
    this.db
      .query("INSERT OR REPLACE INTO pending_permissions VALUES(?,?,?)")
      .run(permission.id, conversationId, JSON.stringify(permission));
  }
  clearPending(id: string) {
    this.db.query("DELETE FROM pending_permissions WHERE id=?").run(id);
  }
  pendingPermissions(conversationId: string): Permission[] {
    return this.db.query<{ permission_json: string }, [string]>(
      "SELECT permission_json FROM pending_permissions WHERE conversation_id=?",
    ).all(conversationId).map(({ permission_json }) => JSON.parse(permission_json) as Permission);
  }

  isConversationUndispatched(id: string) {
    const used = this.db.query(`SELECT 1 FROM messages WHERE conversation_id=?
      UNION ALL SELECT 1 FROM tasks WHERE conversation_id=?
      UNION ALL SELECT 1 FROM native_sessions WHERE conversation_id=?
      UNION ALL SELECT 1 FROM events WHERE conversation_id=?
      UNION ALL SELECT 1 FROM pending_permissions WHERE conversation_id=? LIMIT 1`).get(id, id, id, id, id);
    return !used && !this.operation(`principal:${id}`);
  }

  deleteUndispatchedConversation(id: string) {
    this.db.transaction(() => {
      if (!this.isConversationUndispatched(id)) return;
      this.db.query("DELETE FROM conversations WHERE id=?").run(id);
      sessionsChanged();
      this.db.query("DELETE FROM preferences WHERE key=?").run(`conversation-instructions:${id}`);
    }).immediate();
  }

  recover(conversationId: string) {
    const tasks = this.tasks(conversationId);
    const rewritten: string[] = [];
    for (const task of tasks)
      if (task.awaitingAuthentication && !task.dispatched) {
        task.state = "waiting";
        this.saveTask(task);
        rewritten.push(task.id);
      } else if (!settledStates.includes(task.state)) {
        const interrupted = task.state !== "unknown";
        task.state = "unknown";
        task.error = t("store.interrupted");
        if (interrupted) (task.history ??= []).push({
          at:new Date().toISOString(),state:"unknown",target:task.executionTarget,bytes:task.transferBytes,
        });
        this.saveTask(task);
        rewritten.push(task.id);
        if (interrupted)
          this.event(conversationId, task.id, "error", { version: 2, message: task.error, state: task.state, engine: task.engine, projectId: task.rootId });
      }
    this.db.query("DELETE FROM pending_permissions WHERE conversation_id=?").run(conversationId);
    return { tasks, rewritten };
  }
  operation(id: string) {
    const row = this.db
      .query("SELECT operation_json FROM operations WHERE id=?")
      .get(id) as { operation_json: string } | null;
    return row ? JSON.parse(row.operation_json) : undefined;
  }
  saveOperation(id: string, operation: unknown) {
    this.db
      .query("INSERT OR REPLACE INTO operations VALUES(?,?)")
      .run(id, JSON.stringify(operation));
  }
  savedWorkspaceFolders(workspaceId: string): SavedWorkspaceFolder[] {
    const saved: (string | SavedWorkspaceFolder)[] = JSON.parse(this.preference(`workspace-folders:${workspaceId}`) ?? "[]");
    return saved.map((folder) => (typeof folder === "string" ? { path: folder } : folder));
  }
  private saveWorkspaceFolders(workspaceId: string, folders: SavedWorkspaceFolder[]) {
    this.setPreference(
      `workspace-folders:${workspaceId}`,
      JSON.stringify(folders.map((folder) => (folder.name ? folder : folder.path))),
    );
  }
  addWorkspaceFolder(workspaceId: string, path: string) {
    this.db.transaction(() => {
      const folders = this.savedWorkspaceFolders(workspaceId);
      if (!folders.some((folder) => folder.path === path))
        this.saveWorkspaceFolders(workspaceId, [...folders, { path }]);
    }).immediate();
  }
  removeWorkspaceFolders(workspaceId: string, paths: string[]) {
    this.db.transaction(() => {
      this.saveWorkspaceFolders(
        workspaceId,
        this.savedWorkspaceFolders(workspaceId).filter((folder) => !paths.includes(folder.path)),
      );
    }).immediate();
  }
  hasImportedWorkspaceFile(workspaceId: string) {
    return this.preference(`workspace-folders:${workspaceId}:imported`) !== undefined;
  }
  importWorkspaceFile(workspaceId: string, declaredFolders: SavedWorkspaceFolder[]) {
    this.db.transaction(() => {
      const declaredPaths = declaredFolders.map((folder) => folder.path);
      const addedBefore = this.savedWorkspaceFolders(workspaceId).filter((folder) => !declaredPaths.includes(folder.path));
      this.saveWorkspaceFolders(workspaceId, [...declaredFolders, ...addedBefore]);
      this.setPreference(`workspace-folders:${workspaceId}:imported`, "1");
    }).immediate();
  }
  preference(key: string) {
    const row = this.db
      .query("SELECT value FROM preferences WHERE key=?")
      .get(key) as { value: string } | null;
    return row?.value;
  }
  setPreference(key: string, value: string) {
    this.db
      .query("INSERT OR REPLACE INTO preferences VALUES(?,?)")
      .run(key, value);
  }
  preferenceKeys(prefix: string): string[] {
    return (
      this.db
        .query("SELECT key FROM preferences WHERE substr(key, 1, length(?1)) = ?1")
        .all(prefix) as { key: string }[]
    ).map(({ key }) => key);
  }
  deletePreference(key: string) {
    this.db.query("DELETE FROM preferences WHERE key=?").run(key);
  }
  deletePreferences(prefix: string) {
    if (!prefix) throw new Error(t("store.emptyPreferencePrefix"));
    this.db
      .query("DELETE FROM preferences WHERE substr(key, 1, length(?)) = ?")
      .run(prefix, prefix);
  }
  holder(conversationId: string): number | undefined {
    const pid = Number(this.preference(`lease:${conversationId}`));
    return pid && pid !== process.pid && isProcessAlive(pid) ? pid : undefined;
  }
  claim(conversationId: string) {
    this.db
      .transaction(() => {
        if (this.holder(conversationId))
          throw new Error(t("store.sessionHeld"));
        this.setPreference(`lease:${conversationId}`, String(process.pid));
      })
      .immediate();
    sessionsChanged();
  }
  release(conversationId: string) {
    this.db
      .query("DELETE FROM preferences WHERE key=? AND value=?")
      .run(`lease:${conversationId}`, String(process.pid));
    sessionsChanged();
  }
  operations(): any[] {
    return (
      this.db.query("SELECT operation_json FROM operations").all() as { operation_json: string }[]
    ).map((row) => JSON.parse(row.operation_json));
  }
  close() {
    this.db.close();
  }
}
