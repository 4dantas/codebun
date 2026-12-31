import type { Preferences, PreferenceUpdate } from "../../ports/persistence";
import { isProcessAlive } from "../process/process-liveness";
import { enableWriteAheadLog, installSchema, isCurrentSchema, SQLITE_BUSY_TIMEOUT_MS } from "./schema";
import { t } from "../../i18n/core";
import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDirectory } from "./state-directory";
import { type SavedWorkspaceFolder } from "../../domain/types";
import { sessionsChanged } from "./sessions-revision";

export class PreferenceStore implements Preferences {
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
  comparePreference(key: string, expected: string | undefined, value: string, { related, enabledKey }: PreferenceUpdate) {
    return this.db.transaction(() => {
      if (this.preference(enabledKey) === "0" || this.preference(key) !== expected) return false;
      this.setPreference(key, value);
      for (const [name, text] of Object.entries(related)) this.setPreference(name, text);
      return true;
    }).immediate();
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
