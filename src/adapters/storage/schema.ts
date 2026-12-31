import { SQLiteError, type Database } from "bun:sqlite";
import { t } from "../../i18n/core";
import { migrateStoredContracts, renameStoredColumns } from "./contract-migration";

export const SQLITE_BUSY_TIMEOUT_MS = 5000;
const SCHEMA_VERSION = 5;
export const settledDeliveryCondition =
  "(json_extract(task_json,'$.editing')=1 OR json_extract(task_json,'$.outcome.hasDecidedFindings')=1)";

const incrementWorkspaceRevisionSql = (workspaceIdExpression: string) =>
  `INSERT INTO session_revisions(workspace_id,revision) VALUES(${workspaceIdExpression},1) ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;`;
const incrementSessionWorkspaceRevisionSql = (
  conversationIdExpression: string,
) =>
  `INSERT INTO session_revisions(workspace_id,revision) SELECT workspace_id,1 FROM conversations WHERE id=${conversationIdExpression} ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;`;
interface RevisionTrigger {
  name: string;
  event: string;
  table: string;
  body: string;
  when?: string;
}

const revisionTriggerSql = ({ name, event, table, body, when = "" }: RevisionTrigger) =>
  `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${table} ${when ? `WHEN ${when} ` : ""}BEGIN ${body} END;`;
const sessionRevisionSchema = [
  "CREATE TABLE IF NOT EXISTS session_revisions(workspace_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);",
  revisionTriggerSql({
    name: "session_rev_conversation_insert",
    event: "INSERT",
    table: "conversations",
    body: incrementWorkspaceRevisionSql("NEW.workspace_id"),
  }),
  revisionTriggerSql({
    name: "session_rev_conversation_update",
    event: "UPDATE",
    table: "conversations",
    body: incrementWorkspaceRevisionSql("NEW.workspace_id"),
  }),
  revisionTriggerSql({
    name: "session_rev_conversation_move",
    event: "UPDATE OF workspace_id",
    table: "conversations",
    body: incrementWorkspaceRevisionSql("OLD.workspace_id"),
    when: "OLD.workspace_id <> NEW.workspace_id",
  }),
  revisionTriggerSql({
    name: "session_rev_conversation_delete",
    event: "DELETE",
    table: "conversations",
    body: incrementWorkspaceRevisionSql("OLD.workspace_id"),
  }),
  ...["session_stars", "session_folder_items", "session_archive", "session_snooze"].flatMap(
    (table) => [
      revisionTriggerSql({
        name: `session_rev_${table}_insert`,
        event: "INSERT",
        table: table,
        body: incrementSessionWorkspaceRevisionSql("NEW.conversation_id"),
      }),
      revisionTriggerSql({
        name: `session_rev_${table}_delete`,
        event: "DELETE",
        table: table,
        body: incrementSessionWorkspaceRevisionSql("OLD.conversation_id"),
      }),
    ],
  ),
  revisionTriggerSql({
    name: "session_rev_lease_insert",
    event: "INSERT",
    table: "preferences",
    body: incrementSessionWorkspaceRevisionSql("substr(NEW.key,7)"),
    when: "NEW.key LIKE 'lease:%'",
  }),
  revisionTriggerSql({
    name: "session_rev_lease_update",
    event: "UPDATE",
    table: "preferences",
    body: incrementSessionWorkspaceRevisionSql("substr(NEW.key,7)"),
    when: "NEW.key LIKE 'lease:%'",
  }),
  "CREATE TABLE IF NOT EXISTS session_activity(conversation_id TEXT PRIMARY KEY, last_user_message_at TEXT NOT NULL);",
  "INSERT OR IGNORE INTO session_activity SELECT conversation_id, MAX(recorded_at) FROM messages WHERE role='user' GROUP BY conversation_id;",
  revisionTriggerSql({
    name: "session_rev_user_message",
    event: "INSERT",
    table: "messages",
    body: `INSERT OR REPLACE INTO session_activity VALUES(NEW.conversation_id, NEW.recorded_at); ${incrementSessionWorkspaceRevisionSql("NEW.conversation_id")}`,
    when: "NEW.role='user'",
  }),
  revisionTriggerSql({
    name: "session_rev_lease_delete",
    event: "DELETE",
    table: "preferences",
    body: incrementSessionWorkspaceRevisionSql("substr(OLD.key,7)"),
    when: "OLD.key LIKE 'lease:%'",
  }),
].join("\n");

const additiveSessionSchema = `CREATE TABLE IF NOT EXISTS session_folders(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_folder_items(conversation_id TEXT PRIMARY KEY, folder_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_stars(conversation_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_archive(conversation_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_snooze(conversation_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, wake_at TEXT);
      ${sessionRevisionSchema}`;

export function enableWriteAheadLog(database: Database) {
  const deadline = performance.now() + SQLITE_BUSY_TIMEOUT_MS;
  while (true) {
    try {
      const journalMode = database.query("PRAGMA journal_mode").get() as {
        journal_mode: string;
      };
      if (journalMode.journal_mode !== "wal")
        database.exec("PRAGMA journal_mode=WAL;");
      database.exec("PRAGMA synchronous=NORMAL;");
      return;
    } catch (error) {
      if (
        !(error instanceof SQLiteError) ||
        error.code !== "SQLITE_BUSY" ||
        performance.now() >= deadline
      )
        throw error;
      Bun.sleepSync(10);
    }
  }
}

function readSchemaVersion(database: Database) {
  const { user_version: version } = database
    .query("PRAGMA user_version")
    .get() as { user_version: number };
  if (version > SCHEMA_VERSION) throw new Error(t("store.newerDatabase"));
  return version;
}

export function isCurrentSchema(database: Database) {
  return (
    readSchemaVersion(database) === SCHEMA_VERSION &&
    (
      database
        .query(
          "SELECT count(*) AS presentObjects FROM sqlite_schema WHERE (type='trigger' AND name IN ('session_rev_lease_delete','session_rev_session_archive_delete','session_rev_session_snooze_delete','session_rev_user_message','session_rev_conversation_move')) OR (type='index' AND name='tasks_settled_deliveries')",
        )
        .get() as { presentObjects: number }
    ).presentObjects === 6
  );
}

function ensureStoredColumn(database: Database, table: string, column: string) {
  const columns = database.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some(({ name }) => name === column))
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT;`);
}

export function installSchema(database: Database) {
  database
    .transaction(() => {
      if (isCurrentSchema(database)) return;
      const previousVersion = readSchemaVersion(database);
      if (previousVersion < 3) renameStoredColumns(database);
      database.exec(`CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, conversation_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, engine TEXT, recorded_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id,id);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, task_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks(conversation_id);
      CREATE TABLE IF NOT EXISTS native_sessions(conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, engine TEXT NOT NULL, native_id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL, PRIMARY KEY(conversation_id,actor_id,engine));
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, recorded_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_conversation ON events(conversation_id,kind,id);
      CREATE INDEX IF NOT EXISTS events_kind_at ON events(kind,recorded_at);
      CREATE TABLE IF NOT EXISTS pending_permissions(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, permission_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, operation_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      ${additiveSessionSchema}`);
      ensureStoredColumn(database, "messages", "sender");
      ensureStoredColumn(database, "messages", "mention_ranges");
      if (previousVersion < 3) migrateStoredContracts(database);
      ensureStoredColumn(database, "session_snooze", "wake_at");
      database.exec(`PRAGMA user_version=${SCHEMA_VERSION};
        DROP INDEX IF EXISTS tasks_verified;
        CREATE INDEX IF NOT EXISTS tasks_settled_deliveries ON tasks(id)
        WHERE ${settledDeliveryCondition};`);
    })
    .immediate();
}
