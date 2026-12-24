import { SQLiteError, type Database } from "bun:sqlite";
import { TOOL_DETAIL_LIMIT, trimToolDetail } from "./tool-detail";

export const TOOL_RETENTION_DAYS = 30;
export const VOICE_EVENT_RETENTION_DAYS = 90;
const PERFORMANCE_RETENTION_DAYS = 180;
const DAY_MS = 86_400_000;
const EVENT_BATCH_SIZE = 2000;
const VACUUM_PAGES = 1024;
const toolDetailsCompactionCursorKey = "maintenance:tool-details-compacted-through-event-id";

export type DatabasePhase =
  "retention" | "details" | "vacuum" | "reclaim" | "checkpoint";

type RunMaintenanceStep = <T>(
  phase: DatabasePhase,
  action: () => T,
  progress?: number,
) => Promise<T>;
type RequestMaintenancePermit = (
  phase: DatabasePhase,
  progress?: number,
) => Promise<void>;

export async function maintainDatabase(
  database: Database,
  permit: RequestMaintenancePermit,
  now = Date.now(),
) {
  const runStep: RunMaintenanceStep = async (phase, action, progress) => {
    for (;;) {
      await permit(phase, progress);
      try {
        return action();
      } catch (error) {
        if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY")
          throw error;
        await Bun.sleep(250);
      }
    }
  };
  await expireOldEvents(database, runStep, now);
  await compactToolDetails(database, runStep);
  await reclaimDatabasePages(database, runStep);
}

async function expireOldEvents(
  database: Database,
  runStep: RunMaintenanceStep,
  now: number,
) {
  const deleteExpiredBatch = database.query(`DELETE FROM events WHERE id IN (
    SELECT id FROM events WHERE kind=? AND recorded_at<? LIMIT ${EVENT_BATCH_SIZE}
  )`);
  for (const [kind, days] of [
    ["performance", PERFORMANCE_RETENTION_DAYS],
    ["tool", TOOL_RETENTION_DAYS],
    ["call", VOICE_EVENT_RETENTION_DAYS],
    ["dictation", VOICE_EVENT_RETENTION_DAYS],
  ] as const) {
    const cutoff = new Date(now - days * DAY_MS).toISOString();
    while (
      (await runStep(
        "retention",
        () => deleteExpiredBatch.run(kind, cutoff).changes,
      )) === EVENT_BATCH_SIZE
    ) {}
  }
}

async function compactToolDetails(
  database: Database,
  runStep: RunMaintenanceStep,
) {
  const savedCursor = database
    .query<{ value: string }, [string]>(
      "SELECT value FROM preferences WHERE key=?",
    )
    .get(toolDetailsCompactionCursorKey);
  let cursor = Number(savedCursor?.value) || 0;
  const lastEventId = database
    .query<{ id: number }, []>("SELECT coalesce(max(id), 0) AS id FROM events")
    .get()!.id;
  const selectBatch = database.query<
    { id: number; detail: string | null },
    [number, number]
  >(`
    SELECT id, CASE WHEN kind='tool' AND json_type(payload_json,'$.detail')='text'
      AND length(CAST(json_extract(payload_json,'$.detail') AS BLOB))>${TOOL_DETAIL_LIMIT}
      THEN json_extract(payload_json,'$.detail') END AS detail
    FROM events WHERE id>? AND id<=? ORDER BY id LIMIT ${EVENT_BATCH_SIZE}
  `);
  const writeToolDetail = database.query(
    "UPDATE events SET payload_json=json_set(payload_json,'$.detail',?) WHERE id=?",
  );
  const saveCursor = database.query(`INSERT INTO preferences VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
  const compactBatch = database.transaction(
    (rows: { id: number; detail: string }[], last: number) => {
      for (const { id, detail } of rows)
        writeToolDetail.run(trimToolDetail(detail)!, id);
      saveCursor.run(toolDetailsCompactionCursorKey, String(last));
    },
  );
  const firstCursor = cursor;
  while (cursor < lastEventId) {
    const progress = (cursor - firstCursor) / (lastEventId - firstCursor);
    const rows = await runStep(
      "details",
      () => selectBatch.all(cursor, lastEventId),
      progress,
    );
    if (!rows.length) break;
    const oversizedDetails = rows.filter(
      (row): row is { id: number; detail: string } =>
        row.detail !== null && row.detail.length > TOOL_DETAIL_LIMIT,
    );
    const nextCursor = rows.at(-1)!.id;
    await runStep(
      "details",
      () => compactBatch.immediate(oversizedDetails, nextCursor),
      progress,
    );
    cursor = nextCursor;
  }
}

async function reclaimDatabasePages(
  database: Database,
  runStep: RunMaintenanceStep,
) {
  const readVacuumMode = () =>
    database.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()!
      .auto_vacuum;
  if (readVacuumMode() !== 2) {
    await runStep("vacuum", () => {
      database.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM;");
      if (readVacuumMode() !== 2)
        throw new Error("SQLite could not enable incremental vacuum");
    });
  }
  const countFreePages = () =>
    database
      .query<{ freelist_count: number }, []>("PRAGMA freelist_count")
      .get()!.freelist_count;
  const originalFreePages = countFreePages();
  let remainingPages = originalFreePages;
  while (remainingPages > 0) {
    await runStep(
      "reclaim",
      () => database.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`),
      1 - remainingPages / originalFreePages,
    );
    remainingPages = countFreePages();
  }
  const checkpoint = database.query<{ busy: number }, []>(
    "PRAGMA wal_checkpoint(TRUNCATE)",
  );
  while ((await runStep("checkpoint", () => checkpoint.get()))?.busy)
    await Bun.sleep(250);
}
