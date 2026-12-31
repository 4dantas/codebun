import { stateDirectory } from "./state-directory";
import { isProcessAlive } from "../process/process-liveness";
import type { ConversationStore, NativeSessionLocation, PrincipalSwitchRecord, TaskStore } from "../../ports/persistence";
import { t } from "../../i18n/core";
import { type Conversation, type Permission, type EngineId, type Workspace, settledStates } from "../../domain/types";
import { sessionsChanged } from "./sessions-revision";
import { TaskRowStore } from "./task-store";

export type { StoredSession } from "../../ports/persistence";
export { sessionsChanged, sessionsRevisionNow } from "./sessions-revision";
export { stateDirectory };
export { isProcessAlive };

export class Store extends TaskRowStore implements ConversationStore, TaskStore {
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
  moveConversationToWorkspace(conversation: Conversation, workspace: Workspace) {
    this.writeSessionChanges(() => {
      this.moveSession(conversation.id, null);
      this.db.query("DELETE FROM native_sessions WHERE conversation_id=?").run(conversation.id);
      this.db.query("UPDATE conversations SET workspace_id=?, conversation_json=? WHERE id=?")
        .run(workspace.id, JSON.stringify({ ...conversation, workspace }), conversation.id);
    });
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
  workspaceFolderPaths(): string[] {
    return this.db.query<{ path: string }, []>(`
      SELECT DISTINCT json_extract(folder.value,'$.path') AS path
      FROM conversations, json_each(json_extract(conversation_json,'$.workspace.folders')) AS folder
      WHERE json_extract(folder.value,'$.path') IS NOT NULL
    `).all().map((row) => row.path);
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
    { engine, nativeId, cwd, cursor = 0 }: NativeSessionLocation,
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
}
