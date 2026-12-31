import type { Database } from "bun:sqlite";

export function renameStoredColumns(database: Database) {
  if (database.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pending'").get())
    database.exec("ALTER TABLE pending RENAME TO pending_permissions");

  const storedColumns = [
    ["conversations", "data", "conversation_json"],
    ["messages", "at", "recorded_at"],
    ["tasks", "data", "task_json"],
    ["events", "data", "payload_json"],
    ["events", "at", "recorded_at"],
    ["pending_permissions", "data", "permission_json"],
    ["operations", "data", "operation_json"],
    ["session_activity", "at", "last_user_message_at"],
    ["session_revisions", "rev", "revision"],
  ] as const;
  for (const [table, oldColumn, newColumn] of storedColumns) {
    if (database.query<{ name: string }, [string]>(`SELECT name FROM pragma_table_info('${table}') WHERE name=?`).get(oldColumn))
      database.exec(`ALTER TABLE ${table} RENAME COLUMN ${oldColumn} TO ${newColumn}`);
  }
}

type JsonFieldRename = readonly [oldPath: string, newPath: string];

function needsJsonFieldRename(source: string, [oldPath, newPath]: JsonFieldRename) {
  return `json_type(${source},'${oldPath}') IS NOT NULL AND json_type(${source},'${newPath}') IS NULL`;
}

interface JsonArrayRename {
  table: string;
  column: string;
  path: string;
  fields: readonly JsonFieldRename[];
  filter?: string;
}

function renameJsonFieldsInArray(
  database: Database,
  { table, column, path, fields, filter = "TRUE" }: JsonArrayRename,
) {
  const source = `CASE WHEN json_valid(stored.${column}) THEN stored.${column} END`;
  const array = `(${source}) -> '${path}'`;
  const needsRename = fields.map((field) => `(${needsJsonFieldRename("entry.value", field)})`).join(" OR ");
  const renamedEntry = fields.reduce(
    (entry, [oldPath, newPath]) =>
      `CASE WHEN ${needsJsonFieldRename("entry.value", [oldPath, newPath])}
        THEN json_remove(json_insert(${entry},'${newPath}',entry.value -> '${oldPath}'),'${oldPath}')
        ELSE ${entry} END`,
    "entry.value",
  );
  database.exec(`
    UPDATE ${table} AS stored
    SET ${column} = json_set(stored.${column},'${path}',json((
      SELECT json_group_array(json(updated_entry))
      FROM (
        SELECT CASE WHEN entry.type='object' THEN ${renamedEntry}
                 ELSE (${array}) -> entry.key END AS updated_entry
        FROM json_each(${array}) AS entry ORDER BY entry.key
      )
    )))
    WHERE ${filter} AND json_type(${array})='array'
      AND EXISTS (
        SELECT 1 FROM json_each(${array}) AS entry
        WHERE CASE WHEN entry.type='object' THEN ${needsRename} END
      );
  `);
}

function renamePreferences(database: Database) {
  const renameKey = database.query("UPDATE OR IGNORE preferences SET key=? WHERE key=?");
  for (const [oldKey, newKey] of [
    ["desktop:files", "desktop:granted-files"],
    ["desktop:recents", "desktop:recent-workspaces"],
    ["desktop:workspace", "desktop:last-workspace"],
    ["limits", "delegation-limits"],
    ["maintenance:tool-detail-id", "maintenance:tool-details-compacted-through-event-id"],
  ] as const) renameKey.run(newKey, oldKey);

  const renamePrefix = database.query(`
    UPDATE OR IGNORE preferences SET key=?1 || substr(key,length(?2)+1)
    WHERE substr(key,1,length(?2))=?2
  `);
  for (const [oldPrefix, newPrefix] of [
    ["mcp:", "conversation-mcp-sources:"],
    ["plugin:", "engine-connected:"],
    ["settings:", "engine-model-settings:"],
  ] as const) renamePrefix.run(newPrefix, oldPrefix);
}

export function migrateStoredContracts(database: Database) {
  const renameTaskField = database.query(`
    UPDATE tasks SET task_json=json_remove(json_insert(task_json,?2,task_json -> ?1),?1)
    WHERE CASE WHEN json_valid(task_json)
      THEN json_type(task_json,?1) IS NOT NULL AND json_type(task_json,?2) IS NULL END
  `);
  for (const [oldPath, newPath] of [
    ["$.review.of", "$.review.reviewTarget"],
    ["$.review.carried", "$.review.carriedFindingIds"],
    ["$.changeSet.finishLog", "$.changeSet.worktreeFinishLog"],
    ["$.changeSet.finishFailed", "$.changeSet.didWorktreeFinishFail"],
    ["$.outcome.at", "$.outcome.evaluatedAt"],
  ] as const) renameTaskField.run(oldPath, newPath);

  renameJsonFieldsInArray(database, {
    table: "pending_permissions",
    column: "permission_json",
    path: "$.questions",
    fields: [["$.other", "$.allowsOtherAnswer"]],
  });
  renameJsonFieldsInArray(database, {
    table: "preferences",
    column: "value",
    path: "$",
    fields: [
      ["$.ask", "$.questionId"],
      ["$.shown", "$.displayedMessageId"],
    ],
    filter: "stored.key GLOB 'queue:*'",
  });
  renamePreferences(database);
}
