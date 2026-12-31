import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./helpers";
import { Store } from "../src/adapters/storage/store";
import { settledDeliveryCondition } from "../src/adapters/storage/schema";
import { t } from "../src/i18n/core";
import { agentName } from "../src/domain/agent-identity";
import type { Task } from "../src/domain/types";

test("opening an initialized store does not wait for another connection's writer lock", async () => {
  const repositoryFixture = await fixture();
  const writer = new Store(join(repositoryFixture.directory, "shared.db"));
  try {
    writer.setPreference("example", "committed");
    writer.db.exec("BEGIN IMMEDIATE");
    writer.setPreference("example", "writing");
    const reader = new Store(writer.path);
    try {
      expect(reader.preference("example")).toBe("committed");
    } finally {
      reader.close();
    }
  } finally {
    writer.close();
    await repositoryFixture.cleanup();
  }
});

test("preference deletion rejects an empty prefix and preserves all preferences", async () => {
  const repositoryFixture = await fixture();
  const store = new Store(join(repositoryFixture.directory, "state/db"));
  try {
    store.setPreference("feature:a_%:key", "remove");
    store.setPreference("feature:abc:key", "keep");
    expect(() => store.deletePreferences("")).toThrow(t("store.emptyPreferencePrefix"));
    expect(store.preference("feature:a_%:key")).toBe("remove");
    expect(store.preference("feature:abc:key")).toBe("keep");
    store.deletePreferences("feature:a_%:");
    expect(store.preference("feature:a_%:key")).toBeUndefined();
    expect(store.preference("feature:abc:key")).toBe("keep");
  } finally { store.close(); await repositoryFixture.cleanup(); }
});

test("workspace folders saved as plain paths stay readable, and an imported workspace file keeps names and earlier additions", async () => {
  const repositoryFixture = await fixture();
  const store = new Store(join(repositoryFixture.directory, "state/db"));
  try {
    store.setPreference("workspace-folders:legacy", JSON.stringify(["/work/library"]));
    expect(store.savedWorkspaceFolders("legacy")).toEqual([{ path: "/work/library" }]);
    expect(store.hasImportedWorkspaceFile("legacy")).toBe(false);
    store.addWorkspaceFolder("legacy", "/work/tools");
    store.addWorkspaceFolder("legacy", "/work/tools");
    expect(store.preference("workspace-folders:legacy")).toBe(JSON.stringify(["/work/library", "/work/tools"]));
    store.importWorkspaceFile("legacy", [{ path: "/work/app", name: "App" }, { path: "/work/library" }]);
    expect(store.hasImportedWorkspaceFile("legacy")).toBe(true);
    expect(store.savedWorkspaceFolders("legacy")).toEqual([
      { path: "/work/app", name: "App" },
      { path: "/work/library" },
      { path: "/work/tools" },
    ]);
    store.removeWorkspaceFolders("legacy", ["/work/library"]);
    expect(store.savedWorkspaceFolders("legacy").map((folder) => folder.path)).toEqual(["/work/app", "/work/tools"]);
    store.deletePreferences("workspace-folders:legacy");
    expect(store.savedWorkspaceFolders("legacy")).toEqual([]);
    expect(store.hasImportedWorkspaceFile("legacy")).toBe(false);
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("schema v1 migrates without rewriting history and preserves authors/names across reopens", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "legacy.db");
  const at = "2026-01-01T00:00:00.000Z";
  const legacy: Task = {
    id: "legacy-delegate", conversationId: "c", parentId: "principal:old", engine: "claude",
    rootId: "root", prompt: "Review", depth: 1, state: "completed", editing: false,
    generation: 0, nativeId: "native-original", createdAt: at, updatedAt: at,
  };
  let store: Store | undefined;
  try {
    const legacyDatabase = new Database(path);
    legacyDatabase.exec(`
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, engine TEXT, at TEXT NOT NULL);
      CREATE TABLE tasks(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE native_sessions(conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, engine TEXT NOT NULL, native_id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL, PRIMARY KEY(conversation_id,actor_id,engine));
      CREATE TABLE preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version=1;
    `);
    legacyDatabase.query("INSERT INTO messages VALUES(?,?,?,?,?,?,?)").run(7, "c", "principal:old", "user", "Existing user text", "codex", at);
    legacyDatabase.query("INSERT INTO messages VALUES(?,?,?,?,?,?,?)").run(8, "c", "principal:old", "system", "Mensagem de old-id: legacy text", "codex", at);
    legacyDatabase.query("INSERT INTO tasks VALUES(?,?,?)").run(legacy.id, "c", JSON.stringify(legacy));
    legacyDatabase.query("INSERT INTO native_sessions VALUES(?,?,?,?,?,?)").run("c", "principal:root", "codex", "resume-original", 8, repositoryFixture.repo);
    legacyDatabase.query("INSERT INTO preferences VALUES(?,?)").run("availability:existing", '{"agents":["codex","claude"]}');
    legacyDatabase.close();

    store = new Store(path);
    expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
    expect(store.messages("c").map((message) => [message.id, message.text, message.sender, message.recordedAt])).toEqual([
      [7, "Existing user text", undefined, at], [8, "Mensagem de old-id: legacy text", undefined, at],
    ]);
    const fallback = store.tasks("c")[0]!;
    expect(fallback).toEqual({ ...legacy, name: agentName(legacy) });
    store.saveTask(fallback);
    const persistedTask = JSON.parse((store.db.query("SELECT task_json AS data FROM tasks WHERE id=?").get(legacy.id) as { data: string }).data);
    expect(persistedTask.name).toBe(fallback.name);
    expect(persistedTask.nativeId).toBe("native-original");
    const legacyNamedTask = { ...legacy, id: "named-legacy", name: "Bento da Silva" };
    store.db.query("INSERT INTO tasks VALUES(?,?,?)").run(legacyNamedTask.id, "legacy-names", JSON.stringify({ ...legacyNamedTask, conversationId: "legacy-names" }));
    const loadedNamedTask = store.tasks("legacy-names")[0]!;
    expect(loadedNamedTask.name).toBe("Bento da Silva");
    expect(agentName(loadedNamedTask)).toBe("Bento");
    store.saveTask({ ...loadedNamedTask, state: "failed" });
    expect(JSON.parse((store.db.query("SELECT task_json AS data FROM tasks WHERE id=?").get(legacyNamedTask.id) as { data: string }).data).name).toBe("Bento da Silva");
    store.saveTask({ ...legacy, id: "named-delegate", name: "  Lia   Lima " });

    const bento = { id: legacy.id, name: fallback.name!, engine: "claude" as const };
    const lia = { id: "named-delegate", name: "Lia Lima", engine: "claude" as const, model: "author-model", effort: "high" };
    const receivedMessageId = store.addMessage("c", "principal:new", {
      role: "assistant",
      content: "Clean reply",
      engine: "claude",
      sender: bento,
    });
    store.addMessage("c", "principal:new", { role: "assistant", content: "Another reply", engine: "claude", sender: lia });
    store.addMessage("c", legacy.id, { role: "assistant", content: "Private delegate text", engine: "claude", sender: bento });
    store.updateMessage(receivedMessageId, "Clean reply updated");
    expect(receivedMessageId).toBe(9);
    store.close();
    store = undefined;

    for (let reopen = 0; reopen < 2; reopen++) {
      store = new Store(path);
      expect(store.messages("c").find((message) => message.id === receivedMessageId)).toMatchObject({
        actorId: "principal:new", text: "Clean reply updated", engine: "claude", sender: bento,
      });
      expect(store.transcript("c").slice(-2).map((message) => message.sender)).toEqual([bento, lia]);
      expect(store.messages("c", 1, { before: receivedMessageId + 1, actorId: "principal:new" })[0]!.sender).toEqual(bento);
      expect(store.search("c", "reply").map((message) => message.sender)).toEqual([lia, bento]);
      expect(store.search("c", "Private", legacy.id)[0]!.sender).toEqual(bento);
      expect(store.tasks("c").map((task) => task.name)).toEqual([fallback.name, "Lia Lima"]);
      expect(store.native("c", "principal:root", "codex")).toEqual({ id: "resume-original", cursor: 8, cwd: repositoryFixture.repo });
      expect(store.preference("availability:existing")).toBe('{"agents":["codex","claude"]}');
      expect(store.userMessages()).toEqual(["Existing user text"]);
      store.close();
      store = undefined;
    }
  } finally {
    store?.close();
    await repositoryFixture.cleanup();
  }
});

test("schema v2 migrates legacy records and preference keys without losing data", async () => {
  const directory = await fixture();
  const path = join(directory.directory, "legacy-contracts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const legacyTask = {
    id: "review", conversationId: "c", review: { of: "local", carried: ["finding"], findings: [] },
    changeSet: { finishLog: "test output", finishFailed: false, patch: "diff" },
    outcome: { verdict: "success", at: timestamp },
  };
  const legacyPending = {
    id: "permission", actorId: "principal", title: "Selection", detail: "",
    questions: [
      { question: "Choose", options: ["First"], other: false },
      { question: "Explain" },
      { question: "Both keys", other: false, allowsOtherAnswer: true },
    ],
  };
  const legacyQueue = [
    { id: "first", text: "Queued", ask: "question", shown: 0, draft: "Draft", attachments: [] },
    { id: "second", text: "Without an active question" },
    { id: "third", text: "Already migrated", shown: 7, displayedMessageId: 12 },
  ];
  const legacyPreferences = [
    ["desktop:files", '["/allowed"]', "desktop:granted-files"],
    ["desktop:recents", '["/recent"]', "desktop:recent-workspaces"],
    ["desktop:workspace", "/previous", "desktop:last-workspace"],
    ["limits", '{"maxActors":5}', "delegation-limits"],
    ["maintenance:tool-detail-id", "12", "maintenance:tool-details-compacted-through-event-id"],
    ["mcp:c", '["local"]', "conversation-mcp-sources:c"],
    ["plugin:codex", "1", "engine-connected:codex"],
    ["settings:claude", '{"model":"sonnet"}', "engine-model-settings:claude"],
  ] as const;
  let store: Store | undefined;
  try {
    const legacy = new Database(path);
    try {
      legacy.exec(`
        CREATE TABLE conversations(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE tasks(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX tasks_verified ON tasks(id) WHERE json_extract(data,'$.outcome.verdict') IN ('success','failure');
        CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, at TEXT NOT NULL);
        CREATE INDEX events_kind_at ON events(kind,at);
        CREATE TABLE pending(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE operations(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE session_activity(conversation_id TEXT PRIMARY KEY, at TEXT NOT NULL);
        CREATE TABLE session_revisions(workspace_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
        PRAGMA user_version=2;
      `);
      legacy.query("INSERT INTO conversations VALUES(?,?,?)").run("c", "workspace", JSON.stringify({ id: "c", title: "Legacy" }));
      legacy.query("INSERT INTO tasks VALUES(?,?,?)").run(legacyTask.id, "c", JSON.stringify(legacyTask));
      legacy.query("INSERT INTO tasks VALUES(?,?,?)").run("mixed", "other", JSON.stringify({
        ...legacyTask, id: "mixed", changeSet: { finishLog: "keep this too", worktreeFinishLog: "current" },
      }));
      legacy.query("INSERT INTO events VALUES(?,?,?,?,?,?)").run(5, "c", "principal", "tool", '{"title":"Legacy tool","detail":"Large"}', timestamp);
      legacy.query("INSERT INTO pending VALUES(?,?,?)").run(legacyPending.id, "c", JSON.stringify(legacyPending));
      legacy.query("INSERT INTO operations VALUES(?,?)").run("principal:c", '{"status":"running"}');
      legacy.query("INSERT INTO session_activity VALUES(?,?)").run("c", timestamp);
      legacy.query("INSERT INTO session_revisions VALUES(?,?)").run("workspace", 12);
      const savePreference = legacy.query("INSERT INTO preferences VALUES(?,?)");
      for (const [key, value] of legacyPreferences) savePreference.run(key, value);
      savePreference.run("engine-connected:codex", "0");
      savePreference.run("queue:c", JSON.stringify(legacyQueue));
      savePreference.run("queue:malformed", "invalid JSON");
      savePreference.run("theme:installed:custom", "1");
    } finally {
      legacy.close();
    }

    store = new Store(path);
    const verifyMigration = (opened: Store) => {
      expect(opened.conversation("c")?.title).toBe("Legacy");
      expect(opened.tasks("c")[0]).toMatchObject({
        review: { reviewTarget: "local", carriedFindingIds: ["finding"], findings: [] },
        outcome: { verdict: "success", evaluatedAt: timestamp },
      });
      expect(opened.inspectTasks("c")[0]!.task.changeSet).toMatchObject({
        worktreeFinishLog: "test output", didWorktreeFinishFail: false, patch: "diff",
      });
      expect(opened.inspectTasks("c", true)[0]!.task.changeSet?.worktreeFinishLog).toBeUndefined();
      expect(opened.inspectTasks("other")[0]!.task.changeSet).toMatchObject({ worktreeFinishLog: "current", finishLog: "keep this too" });
      expect(opened.inspectTasks("other", true)[0]!.task.changeSet).not.toHaveProperty("finishLog");
      expect(opened.toolEvents("c", "principal").map((event) => event.title)).toEqual(["Legacy tool"]);
      expect(opened.toolEvents("c", "principal")[0]!.detail).toBeUndefined();
      expect(opened.db.query("SELECT recorded_at FROM events WHERE id=5").get()).toEqual({ recorded_at: timestamp });
      expect(opened.operation("principal:c")).toEqual({ status: "running" });
      const expectedPending = {
        ...legacyPending, questions: [
          { question: "Choose", options: ["First"], allowsOtherAnswer: false },
          { question: "Explain" },
          { question: "Both keys", other: false, allowsOtherAnswer: true },
        ],
      };
      expect(opened.pendingPermissions("c")).toEqual([expectedPending]);
      expect(JSON.parse(opened.preference("queue:c")!)).toEqual([
        { id: "first", text: "Queued", questionId: "question", displayedMessageId: 0, draft: "Draft", attachments: [] },
        legacyQueue[1],
        legacyQueue[2],
      ]);
      expect(opened.preference("queue:malformed")).toBe("invalid JSON");
      expect(opened.preference("theme:installed:custom")).toBe("1");
      for (const [legacyKey, value, canonicalKey] of legacyPreferences) {
        if (legacyKey === "plugin:codex") {
          expect(opened.preference(legacyKey)).toBe("1");
          expect(opened.preference(canonicalKey)).toBe("0");
        } else {
          expect(opened.preference(legacyKey)).toBeUndefined();
          expect(opened.preference(canonicalKey)).toBe(value);
        }
      }
    };
    verifyMigration(store);
    expect(store.sessionsVersion("workspace")).toBe(12);
    expect(store.db.query("SELECT last_user_message_at FROM session_activity").get()).toEqual({ last_user_message_at: timestamp });
    const messageId = store.addMessage("c", "principal", { role: "user", content: "New message" });
    expect(store.sessionsVersion("workspace")).toBe(13);
    expect(store.db.query("SELECT last_user_message_at FROM session_activity").get()).toEqual({
      last_user_message_at: store.messages("c").find((message) => message.id === messageId)!.recordedAt,
    });
    store.close();
    store = new Store(path);
    verifyMigration(store);
    expect(store.sessionsVersion("workspace")).toBe(13);
  } finally {
    store?.close();
    await directory.cleanup();
  }
});
test("an older binary refuses a newer state schema without changing data", async () => {
  const repositoryFixture = await fixture();
  try {
    const path = join(repositoryFixture.directory, "future.db");
    const db = new Database(path);
    db.exec(
      "CREATE TABLE important(value TEXT); INSERT INTO important VALUES('preserve'); PRAGMA user_version=999;",
    );
    db.close();
    expect(() => new Store(path)).toThrow("mais recente");
    const verificationConnection = new Database(path);
    expect(
      (verificationConnection.query("SELECT value FROM important").get() as any).value,
    ).toBe("preserve");
    verificationConnection.close();
  } finally {
    await repositoryFixture.cleanup();
  }
});
test("a session held by another live process is refused until that process exits", async () => {
  const repositoryFixture = await fixture();
  const other = Bun.spawn(["sleep", "30"]);
  const store = new Store(join(repositoryFixture.directory, "lease.db"));
  try {
    store.claim("mine");
    expect(store.holder("mine")).toBeUndefined();
    store.setPreference("lease:theirs", String(other.pid));
    expect(store.holder("theirs")).toBe(other.pid);
    expect(() => store.claim("theirs")).toThrow("outro terminal");
    other.kill();
    await other.exited;
    expect(store.holder("theirs")).toBeUndefined();
    store.claim("theirs");
    store.release("theirs");
    expect(store.preference("lease:theirs")).toBeUndefined();
  } finally {
    other.kill();
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("a version 2 database opens without folders, and deleting a folder never deletes its sessions", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "state/db");
  let store: Store | undefined;
  try {
    mkdirSync(join(repositoryFixture.directory, "state"), { recursive: true });
    const legacyDatabase = new Database(path);
    legacyDatabase.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, data TEXT NOT NULL); PRAGMA user_version=2;`);
    legacyDatabase.query("INSERT INTO conversations VALUES(?,?,?)").run("c1", "w", JSON.stringify({ id: "c1", workspace: { id: "w" }, title: "Old" }));
    legacyDatabase.close();
    store = new Store(path);
    expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
    const queryPlan = store.db.query(`EXPLAIN QUERY PLAN SELECT task_json FROM tasks
      WHERE ${settledDeliveryCondition}`).all();
    expect(JSON.stringify(queryPlan)).toContain("tasks_settled_deliveries");
    expect(store.folders("w")).toEqual([]);
    expect(store.folderOf("w").size).toBe(0);
    const folderId = store.createFolder("w", "Bugs");
    store.moveSession("c1", folderId);
    expect(store.folderOf("w").get("c1")).toBe(folderId);
    store.renameFolder(folderId, "Fixes");
    expect(store.folders("w")).toEqual([{ id: folderId, name: "Fixes" }]);
    store.deleteFolder(folderId);
    expect(store.folders("w")).toEqual([]);
    expect(store.folderOf("w").has("c1")).toBe(false);
    expect(store.conversation("c1")?.title).toBe("Old");
  } finally {
    store?.close();
    await repositoryFixture.cleanup();
  }
});

test("the store remembers which messages each write touched, and says when it forgot", async () => {
  const repositoryFixture = await fixture();
  const store = new Store(join(repositoryFixture.directory, "state/db"));
  try {
    const userMessageId = store.addMessage("c", "principal:c", { role: "user", content: "a" });
    const replyMessageId = store.addMessage("c", "principal:c", { role: "assistant", content: "b" });
    const other = store.addMessage("d", "principal:d", { role: "user", content: "elsewhere" });
    store.addMessage("c", "call:x", { role: "assistant", content: "said on a call" });
    const initialWriteCount = store.writes;
    store.updateMessage(userMessageId, "a2");
    store.flushMessages([{ id: replyMessageId, text: "b2" }, { id: other, text: "x" }], true);
    expect(store.touchedSince(initialWriteCount)).toEqual([userMessageId, replyMessageId, other]);
    expect(store.touchedSince(store.writes)).toEqual([]);
    expect(store.transcriptRows("c", store.touchedSince(0)!).map((row) => row.text)).toEqual(["a2", "b2"]);
    expect(store.transcriptStart("c", 2)).toBe(userMessageId);
    expect(store.transcriptStart("c", 1)).toBe(replyMessageId);
    expect(store.transcriptStart("c", 400)).toBe(userMessageId);
    expect(store.transcriptStart("empty", 400)).toBeUndefined();
    store.writeSessionChanges(() => {
      for (let revision = 0; revision < 4100; revision++) store.updateMessage(other, String(revision));
    });
    expect(store.touchedSince(store.writes - 1)).toEqual([other]);
    expect(store.touchedSince(store.writes - 4096)).toEqual([other]);
    expect(store.touchedSince(store.writes - 4097)).toBeUndefined();
    expect(store.touchedSince(initialWriteCount)).toBeUndefined();
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("the session revision moves per workspace on row writes, not on messages, and reaches an older database", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "revisions.db");
  const store = new Store(path);
  try {
    const conversation = (id: string, workspace: string) =>
      ({ id, workspace: { id: workspace, name: workspace, source: repositoryFixture.directory, folders: [], activeRootId: "" }, title: id, engine: "codex", mode: "auto", generation: 0, createdAt: new Date().toISOString() }) as never;
    store.saveConversation(conversation("a", "one"));
    store.saveConversation(conversation("b", "two"));
    const firstWorkspaceRevision = store.sessionsVersion("one");
    const secondWorkspaceRevision = store.sessionsVersion("two");
    store.addMessage("a", "main", { role: "assistant", content: "streaming" });
    store.setPreference("draft:a", "typing");
    expect(store.sessionsVersion("one")).toBe(firstWorkspaceRevision);
    store.setSessionStar("a", true);
    store.claim("a");
    expect(store.sessionsVersion("one")).toBe(firstWorkspaceRevision + 2);
    expect(store.sessionsVersion("two")).toBe(secondWorkspaceRevision);
    expect(store.sessionRows("one")).toEqual([expect.objectContaining({ id: "a", starred: true, holderPid: undefined })]);
    store.db.exec("DROP TRIGGER session_rev_lease_delete; DROP TRIGGER session_rev_session_stars_insert;");
  } finally {
    store.close();
  }
  const reopened = new Store(path);
  try {
    const before = reopened.sessionsVersion("one");
    reopened.setSessionStar("a", false);
    reopened.setSessionStar("a", true);
    expect(reopened.sessionsVersion("one")).toBe(before + 2);
  } finally {
    reopened.close();
    await repositoryFixture.cleanup();
  }
});

test("a session rises when written to, never when opened or saved, also on an older database", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "order.db");
  const conversation = (id: string, createdAt: string) =>
    ({ id, workspace: { id: "one", name: "one", source: repositoryFixture.directory, folders: [], activeRootId: "" }, title: id, engine: "codex", mode: "auto", generation: 0, createdAt }) as never;
  const older = new Store(path);
  older.saveConversation(conversation("a", "2026-01-01T00:00:00.000Z"));
  older.saveConversation(conversation("b", "2026-01-02T00:00:00.000Z"));
  older.addMessage("a", "main", { role: "user", content: "first" });
  older.db.exec("DROP TRIGGER session_rev_user_message; DROP TABLE session_activity;");
  older.close();
  const store = new Store(path);
  const sessionOrder = () => store.sessionRows("one").map((row) => row.id);
  try {
    expect(sessionOrder()).toEqual(["a", "b"]);
    store.saveConversation(conversation("b", "2026-01-02T00:00:00.000Z"));
    store.addMessage("b", "main", { role: "assistant", content: "reply" });
    expect(sessionOrder()).toEqual(["a", "b"]);
    const before = store.sessionsVersion("one");
    store.addMessage("b", "main", { role: "user", content: "again" });
    expect(store.sessionsVersion("one")).toBe(before + 1);
    expect(sessionOrder()).toEqual(["b", "a"]);
    store.saveConversation(conversation("c", new Date(Date.now() + 1000).toISOString()));
    expect(sessionOrder()).toEqual(["c", "b", "a"]);
    store.deleteConversation("b");
    expect(store.db.query("SELECT count(*) AS n FROM session_activity WHERE conversation_id='b'").get()).toEqual({ n: 0 });
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("archiving keeps a session out of the list and deleting removes all of it, also on an older database", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "archive.db");
  const conversation = (id: string) =>
    ({ id, workspace: { id: "one", name: "one", source: repositoryFixture.directory, folders: [], activeRootId: "" }, title: id, engine: "codex", mode: "auto", generation: 0, createdAt: new Date().toISOString() }) as never;
  const older = new Store(path);
  older.db.exec("DROP TRIGGER session_rev_session_archive_insert; DROP TRIGGER session_rev_session_archive_delete; DROP TABLE session_archive;");
  older.close();
  const store = new Store(path);
  try {
    store.saveConversation(conversation("a"));
    store.saveConversation(conversation("b"));
    const before = store.sessionsVersion("one");
    store.setSessionArchived("a", true);
    expect(store.sessionsVersion("one")).toBe(before + 1);
    expect(store.isSessionArchived("a")).toBe(true);
    expect(store.sessionRows("one").map((row) => [row.id, row.archived])).toEqual([["b", false], ["a", true]]);
    store.setSessionArchived("a", false);
    expect(store.isSessionArchived("a")).toBe(false);

    store.addMessage("a", "main", { role: "assistant", content: "hello" });
    store.setSessionStar("a", true);
    store.setSessionArchived("a", true);
    store.setPreference("draft:a", "typing");
    store.setPreference("draft:b", "kept");
    store.deleteConversation("a");
    expect(store.conversation("a")).toBeUndefined();
    expect(store.sessionRows("one").map((row) => row.id)).toEqual(["b"]);
    expect(store.preference("draft:a")).toBeUndefined();
    expect(store.preference("draft:b")).toBe("kept");
    for (const table of ["messages", "session_stars", "session_archive"])
      expect(store.db.query(`SELECT count(*) AS n FROM ${table} WHERE conversation_id='a'`).get()).toEqual({ n: 0 });
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("snoozing hides nothing in storage, survives an older database and goes away with the session", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "snooze.db");
  const conversation = (id: string) =>
    ({ id, workspace: { id: "one", name: "one", source: repositoryFixture.directory, folders: [], activeRootId: "" }, title: id, engine: "codex", mode: "auto", generation: 0, createdAt: new Date().toISOString() }) as never;
  const older = new Store(path);
  older.db.exec("DROP TRIGGER session_rev_session_snooze_insert; DROP TRIGGER session_rev_session_snooze_delete; DROP TABLE session_snooze;");
  older.close();
  const store = new Store(path);
  try {
    store.saveConversation(conversation("a"));
    const before = store.sessionsVersion("one");
    store.setSessionSnoozed("a", true);
    expect(store.sessionsVersion("one")).toBe(before + 1);
    expect(store.sessionRows("one")[0]).toMatchObject({ id: "a", snoozed: true });
    store.setSessionSnoozed("a", false);
    expect(store.sessionRows("one")[0]?.snoozed).toBe(false);
    store.setSessionSnoozed("a", true);
    store.deleteConversation("a");
    expect(store.db.query("SELECT count(*) AS n FROM session_snooze").get()).toEqual({ n: 0 });
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("a session needs follow-up until the user opens it or answers", async () => {
  const repositoryFixture = await fixture();
  const store = new Store(join(repositoryFixture.directory, "follow-up.db"));
  const conversation = (id: string) =>
    ({ id, workspace: { id: "one", name: "one", source: repositoryFixture.directory, folders: [], activeRootId: "" }, title: id, engine: "codex", mode: "auto", generation: 0, createdAt: new Date().toISOString() }) as never;
  const needsFollowUp = (id: string) => store.sessionRows("one").find((row) => row.id === id)?.needsFollowUp;
  try {
    store.saveConversation(conversation("a"));
    store.addMessage("a", "main", { role: "user", content: "apply it" });
    expect(needsFollowUp("a")).toBe(false);
    store.addMessage("a", "main", { role: "assistant", content: "Applied.\n\nWant me to do module X too?" });
    expect(needsFollowUp("a")).toBe(true);
    store.acknowledgeFollowUp("a");
    expect(needsFollowUp("a")).toBe(false);
    store.addMessage("a", "main", { role: "assistant", content: "Anything else?" });
    expect(needsFollowUp("a")).toBe(true);
    store.addMessage("a", "main", { role: "user", content: "no" });
    expect(needsFollowUp("a")).toBe(false);
    store.addMessage("a", "main", { role: "assistant", content: "Sure?" });
    store.deleteConversation("a");
    expect(store.preference("followUpSeen:a")).toBeUndefined();
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});

test("a version 3 database preserves indefinite snoozes when it adds wake deadlines", async () => {
  const repositoryFixture = await fixture();
  const path = join(repositoryFixture.directory, "snooze-v3.db");
  const legacy = new Database(path, { create: true });
  const createdAt = "2026-01-01T00:00:00.000Z";
  legacy.exec(`
    CREATE TABLE conversations(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, conversation_json TEXT NOT NULL);
    CREATE TABLE session_snooze(conversation_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    PRAGMA user_version=3;
  `);
  legacy.query("INSERT INTO conversations VALUES(?,?,?)")
    .run("session", "project", JSON.stringify({ title: "Saved", engine: "codex", createdAt }));
  legacy.query("INSERT INTO session_snooze VALUES(?,?)").run("session", createdAt);
  legacy.close();
  const store = new Store(path);
  try {
    expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
    expect(store.db.query("SELECT * FROM session_snooze").get()).toEqual({
      conversation_id: "session", created_at: createdAt, wake_at: null,
    });
    expect(store.sessionRows("project", new Date("2026-02-01"))[0]).toMatchObject({ snoozed: true });
    const wakeAt = "2026-02-02T00:00:00.000Z";
    store.setSessionSnoozed("session", true, wakeAt);
    expect(store.sessionRows("project", new Date("2026-02-01"))[0]).toMatchObject({
      snoozed: true, snoozedUntil: wakeAt,
    });
    expect(store.sessionRows("project", new Date(wakeAt))[0]).toMatchObject({
      snoozed: false, snoozedUntil: undefined,
    });
  } finally {
    store.close();
    await repositoryFixture.cleanup();
  }
});
