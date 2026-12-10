import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { maintainDatabase, type DatabasePhase } from "../src/adapters/storage/maintenance";
import { TOOL_DETAIL_LIMIT, TOOL_DETAIL_SUFFIX } from "../src/adapters/storage/tool-detail";
import { cleanStateFiles } from "../src/adapters/workspace/cleanup";
import { readMetrics } from "../src/adapters/metrics";
import { readMetricsInWorker } from "../desktop/src/host/storage-client";
import { verification } from "../src/domain/models/outcomes";

test("incremental vacuum shrinks the file after lossless verifier projection and detail compaction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-maintenance-"));
  const store = new Store(join(directory, "db"));
  const database = store.db;
  try {
    database.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM");
    const tool = { type: "tool", id: "check", title: "Test", kind: "run", target: "bun test", state: "completed", detail: "🌍".repeat(8192) } as const;
    store.event("c", "written", "tool", tool);
    const persistedEvent = JSON.parse(database.query<{ data: string }, []>("SELECT payload_json AS data FROM events").get()!.data);
    expect(persistedEvent.detail.length).toBeLessThanOrEqual(TOOL_DETAIL_LIMIT);
    expect(persistedEvent.detail.endsWith(TOOL_DETAIL_SUFFIX)).toBe(true);
    database.transaction(() => {
      const insert = database.query("INSERT INTO events(conversation_id,actor_id,kind,payload_json,recorded_at) VALUES('c','legacy','tool',?,?)");
      for (let row = 0; row < 200; row++) insert.run(JSON.stringify(tool), new Date().toISOString());
    })();
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const initialDatabaseBytes = (await stat(store.path)).size;
    const metricsBeforeMaintenance = readMetrics(database);
    expect(await readMetricsInWorker(store.path)).toEqual(metricsBeforeMaintenance);
    const phases = new Set<DatabasePhase>();
    await maintainDatabase(database, async (phase) => { phases.add(phase); });
    expect(phases.has("reclaim")).toBe(true);
    expect(phases.has("vacuum")).toBe(false);
    expect((await stat(store.path)).size).toBeLessThan(initialDatabaseBytes / 3);
    expect((await stat(store.path + "-wal")).size).toBe(0);
    expect(verification(store.toolEvents("c", "legacy"))).toEqual({ command: "bun test", passed: true });
    expect(readMetrics(database)).toEqual(metricsBeforeMaintenance);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("file maintenance preserves protected data, symlink targets, current and leased versions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-files-"));
  const root = join(directory, "state");
  const stale = new Date(Date.now() - 8 * 86400000);
  const createStateFile = async (relative: string, isStale = true) => {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "bytes");
    if (isStale) await utimes(path, stale, stale);
    return path;
  };
  try {
    const removed = [
      await createStateFile("clipboard/old.txt"),
      await createStateFile("processes/123456789abc/alias"),
    ];
    const kept = [
      await createStateFile("../external/keep.txt"),
      await createStateFile("voice/models.bin"),
      await createStateFile("codebun.db"),
      await createStateFile("worktrees/recent/text"),
      await createStateFile("unrecognized/file"),
      await createStateFile("clipboard/recent.txt", false),
      await createStateFile("codegraph/versions/current/bin"),
      await createStateFile(`codegraph/versions/leased/.codebun-session-${process.pid}`),
      await createStateFile("lightpanda/lightpanda"),
    ];
    const oldBundle = await createStateFile("codegraph/versions/old/bin");
    for (const name of ["current", "old", "leased"])
      await utimes(join(root, "codegraph/versions", name), stale, stale);
    await symlink("versions/current", join(root, "codegraph/current"));
    await symlink(join(directory, "external"), join(root, "clipboard/link"));
    await cleanStateFiles(root);
    for (const path of [...removed, oldBundle]) expect(await stat(path).catch(() => null)).toBeNull();
    for (const path of kept) expect(await readFile(path, "utf8")).toBe("bytes");

    await rm(join(root, "clipboard"), { recursive: true });
    await symlink(join(directory, "external"), join(root, "clipboard"));
    await cleanStateFiles(root);
    expect(await readFile(kept[0]!, "utf8")).toBe("bytes");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the host service waits for idle, converts legacy databases in its worker and records reclaimed bytes", async () => {
  const { Maintenance } = await import("../desktop/src/host/services/maintenance");
  const { until } = await import("./helpers");
  const directory = await mkdtemp(join(tmpdir(), "codebun-maintenance-service-"));
  const store = new Store(join(directory, "db"));
  let isIdle = false;
  const service = new Maintenance(store.path, () => isIdle);
  try {
    store.db.query("INSERT INTO events(conversation_id,actor_id,kind,payload_json,recorded_at) VALUES('c','a','tool',?,?)")
      .run(JSON.stringify({ detail: "text".repeat(20_000) }), new Date().toISOString());
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    service.start();
    service.start();
    expect((await service.status()).phase).toBe("waiting");
    expect(store.db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
    isIdle = true;
    await until(() => existsSync(join(directory, "maintenance.json")));
    using reopened = new Database(store.path, { readonly: true });
    expect(reopened.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
    const lastMaintenanceRun = (await service.status()).last;
    expect(lastMaintenanceRun?.bytes).toBeGreaterThan(0);
    expect(await Bun.file(join(directory, "maintenance.json")).json()).toEqual(lastMaintenanceRun);
    expect(store.preference("maintenance:lock")).toBeUndefined();
  } finally {
    await service.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
