import type { MessageInput, MessageFilter } from "../../ports/persistence";
import { type ReplyMeasurement } from "../../domain/reply-metrics";
import { SQLITE_BUSY_TIMEOUT_MS } from "./schema";
import { SQLiteError } from "bun:sqlite";
import type { Message } from "../../domain/types";
import { messageColumns, messageMatches, readMessage, transcriptActor, type MessageRow } from "./message-rows";
import { sessionsChanged } from "./sessions-revision";
import { SessionStore } from "./session-store";

const PROMPT_HISTORY_CHARACTERS = 2048;
const MESSAGE_TOUCH_CAPACITY = 4096;

export class MessageStore extends SessionStore {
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
    { role, content, engine, sender }: MessageInput,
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
    { before = Number.MAX_SAFE_INTEGER, actorId, excludeCalls = false }: MessageFilter = {},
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
}
