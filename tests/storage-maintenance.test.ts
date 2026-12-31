import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile, readdir } from "node:fs/promises";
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
    for (const staging of ["codegraph/.install-a", "rtk/.install-b", "agents/sample/.staging-c"]) {
      removed.push(await createStateFile(`${staging}/download`));
      await utimes(join(root, staging), stale, stale);
    }
    kept.push(
      await createStateFile("rtk/.install-running/download", false),
      await createStateFile("agents/sample/1.0.0/agent"),
    );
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

test("WAL connections do not wait for the disk on each write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-synchronous-"));
  const store = new Store(join(directory, "db"));
  try {
    expect(store.db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(store.db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("expired attachments stay while a message, draft or queue of an existing session cites them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-attachments-"));
  const clipboard = join(directory, "clipboard");
  const stale = new Date(Date.now() - 8 * 86400000);
  const names = ["sent.png", 'draft "quoted".png', "queued.png", "orphan.png", "deleted.png"];
  const store = new Store(join(directory, "db"));
  try {
    await mkdir(clipboard, { recursive: true });
    for (const name of names) {
      await writeFile(join(clipboard, name), "bytes");
      await utimes(join(clipboard, name), stale, stale);
    }
    const cited = (name: string) => JSON.stringify([{ kind: "file", path: join(clipboard, name) }]);
    store.db.query("INSERT INTO conversations VALUES(?,?,?)").run("kept", "workspace", "{}");
    store.addMessage("kept", "principal:0", {
      role: "user",
      content: `look\n\n- ${JSON.stringify(join(clipboard, "sent.png"))}`,
    });
    store.setPreference("attachments:kept", cited('draft "quoted".png'));
    store.setPreference("queue:kept", JSON.stringify([{ text: cited("queued.png") }]));
    store.setPreference("attachments:gone", cited("deleted.png"));
    await cleanStateFiles(directory, Date.now(), store.attachmentCitations());
    expect((await readdir(clipboard)).sort()).toEqual(['draft "quoted".png', "queued.png", "sent.png"]);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an expired attachment is kept only by a citation of its own full path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-attachments-"));
  const clipboard = join(directory, "clipboard");
  const stale = new Date(Date.now() - 8 * 86400000);
  const names = ["report.png", "copied.png", "older.png", "other.png", "listed.png", "ended.png", "linked.png"];
  try {
    await mkdir(clipboard, { recursive: true });
    for (const name of names) {
      await writeFile(join(clipboard, name), "bytes");
      await utimes(join(clipboard, name), stale, stale);
    }
    await cleanStateFiles(directory, Date.now(), [
      `backup at ${join(clipboard, "report.png")}.bak`,
      `/backup${join(clipboard, "copied.png")} and ${join(clipboard, "older.png")}~`,
      `file://${join(clipboard, "linked.png")}`,
      "see /another/project/clipboard/other.png",
      JSON.stringify([{ text: `- ${join(clipboard, "listed.png")}\n- next` }]),
      `look at ${join(clipboard, "ended.png")}.`,
    ]);
    expect((await readdir(clipboard)).sort()).toEqual(["ended.png", "linked.png", "listed.png"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
