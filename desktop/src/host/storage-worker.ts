import { Database } from "bun:sqlite";
import { isProcessAlive, Store } from "../../../src/adapters/storage/store";
import { readMetrics } from "../../../src/adapters/metrics";
import type { MetricsFilter } from "../../../src/domain/metrics";
import { maintainDatabase, type DatabasePhase } from "../../../src/adapters/storage/maintenance";
import { cleanStateFiles, cleanWorktrees } from "../../../src/adapters/workspace/cleanup";
import { enableWriteAheadLog } from "../../../src/adapters/storage/schema";
import { dirname, join } from "node:path";

type Request =
  | { type: "metrics"; path: string; filter?: MetricsFilter }
  | { type: "maintenance"; path: string }
  | { type: "permit" | "stop" };

const worker = self as unknown as {
  onmessage: (event: MessageEvent<Request>) => void;
  postMessage(message: unknown): void;
};
let resume: (() => void) | undefined;
let stopping = false;
const permit = async (phase: DatabasePhase | "files", progress?: number) => {
  if (stopping) throw new Error("Storage maintenance stopped");
  await new Promise<void>((resolve) => {
    resume = resolve;
    worker.postMessage({ type: "progress", phase, progress });
  });
  if (stopping) throw new Error("Storage maintenance stopped");
};

const lockKey = "maintenance:lock";
async function maintain(path: string) {
  using db = new Database(path);
  db.exec("PRAGMA busy_timeout=250");
  enableWriteAheadLog(db);
  const lease = `${process.pid}:${crypto.randomUUID()}`;
  const stored = db.query<{ value: string }, [string]>("SELECT value FROM preferences WHERE key=?");
  const current = stored.get(lockKey)?.value;
  const pid = Number(current?.split(":")[0]);
  if (Number.isInteger(pid) && pid > 0 && pid <= 2_147_483_647 && isProcessAlive(pid)) return false;
  const acquired = db.query(`INSERT INTO preferences VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE preferences.value = ?`)
    .run(lockKey, lease, current ?? null);
  if (!acquired.changes) return false;
  try {
    await permit("files");
    const store = new Store(path);
    try {
      await cleanStateFiles(dirname(path), Date.now(), store.attachmentCitations());
      await cleanWorktrees(join(dirname(path), "worktrees"), store, Date.now(), false);
    } finally {
      store.close();
    }
    await maintainDatabase(db, permit);
  } finally {
    db.exec("PRAGMA busy_timeout=5000");
    db.query("DELETE FROM preferences WHERE key=? AND value=?").run(lockKey, lease);
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return true;
}

worker.onmessage = ({ data }) => {
  if (data.type === "permit" || data.type === "stop") {
    if (data.type === "stop") stopping = true;
    resume?.();
    resume = undefined;
    return;
  }
  void (async () => {
    if (data.type === "maintenance") {
      worker.postMessage({ type: "done", ran: await maintain(data.path) });
    } else if (data.type === "metrics") {
      using db = new Database(data.path, { readonly: true });
      worker.postMessage({ type: "metrics", metrics: db.transaction(() => readMetrics(db, data.filter))() });
    }
  })().catch((error) => worker.postMessage({ type: "error", error: String(error) }));
};
