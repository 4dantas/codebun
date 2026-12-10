import { lstat, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WORKTREE_SWEEP_MS } from "../../../../src/adapters/workspace/cleanup";
import type { StorageMaintenance, StorageReport } from "../../contracts/protocol";
import { storageWorker } from "../storage-client";
import { run } from "../../../../src/adapters/process/process";

const storageCategories = [
  "worktrees",
  "voice",
  "codegraph",
  "lightpanda",
  "clipboard",
  "processes",
] as const;

async function measureDatabaseBytes(path: string) {
  const sizes = await Promise.all(
    ["", "-wal", "-shm"].map((suffix) =>
      lstat(path + suffix).then(
        (fileStats) => fileStats.size,
        () => 0,
      ),
    ),
  );
  return sizes.reduce((sum, bytes) => sum + bytes, 0);
}

async function measureTreeBytes(path: string): Promise<number> {
  const fileStats = await lstat(path).catch(() => undefined);
  if (!fileStats) return 0;
  if (!fileStats.isDirectory()) return fileStats.size;
  let bytes = fileStats.size;
  for (const childName of await readdir(path))
    bytes += await measureTreeBytes(join(path, childName));
  return bytes;
}

async function measureCategoryBytes(directory: string) {
  const diskUsageCommand = Bun.which("du");
  if (!diskUsageCommand) return measureTreeBytes(directory);
  const { stdout } = await run([diskUsageCommand, "-sk", directory]);
  return (Number.parseInt(stdout.toString()) || 0) * 1024;
}

async function measureStorage(
  databasePath: string,
): Promise<StorageReport["sizes"]> {
  const [database, ...categorySizes] = await Promise.all([
    measureDatabaseBytes(databasePath),
    ...storageCategories.map((category) =>
      measureCategoryBytes(join(dirname(databasePath), category)),
    ),
  ]);
  return Object.assign(
    { database },
    Object.fromEntries(
      storageCategories.map((category, index) => [
        category,
        categorySizes[index]!,
      ]),
    ),
  ) as StorageReport["sizes"];
}

export class Maintenance {
  private maintenanceWorker?: Worker;
  private scheduledRun?: ReturnType<typeof setTimeout>;
  private activeRun?: Promise<void>;
  private cachedReport?: Promise<StorageReport>;
  private reportMeasuredAt = 0;
  private progressState: Pick<StorageMaintenance, "phase" | "progress"> = {
    phase: "idle",
  };
  private isStopping = false;

  constructor(
    private databasePath: string,
    private isIdle: () => boolean,
  ) {}

  private get reportPath() {
    return join(dirname(this.databasePath), "maintenance.json");
  }

  schedule(delay = 60_000) {
    clearTimeout(this.scheduledRun);
    if (this.isStopping) return;
    this.scheduledRun = setTimeout(() => this.start(), delay);
    this.scheduledRun.unref?.();
  }

  private async readStorageReport(): Promise<StorageReport> {
    const lastMaintenance = (await Bun.file(this.reportPath)
      .json()
      .catch(() => undefined)) as StorageReport["last"];
    return {
      sizes: await measureStorage(this.databasePath),
      last: lastMaintenance,
    };
  }

  async status(): Promise<StorageMaintenance> {
    if (!this.activeRun && Date.now() - this.reportMeasuredAt >= 30_000)
      this.cachedReport = undefined;
    if (!this.cachedReport) this.reportMeasuredAt = Date.now();
    const report = await (this.cachedReport ??= this.readStorageReport().catch(
      (error) => {
        this.cachedReport = undefined;
        throw error;
      },
    ));
    return { ...report, ...this.progressState };
  }

  start() {
    if (this.isStopping || this.activeRun) return;
    clearTimeout(this.scheduledRun);
    this.progressState = { phase: "waiting" };
    this.activeRun = this.runMaintenance()
      .catch((error) => {
        if (!this.isStopping) {
          console.error("Storage maintenance failed", error);
          this.progressState = { phase: "failed" };
        }
      })
      .finally(() => {
        this.activeRun = undefined;
        this.schedule(WORKTREE_SWEEP_MS);
      });
  }

  private async waitForIdle() {
    while (!this.isStopping && !this.isIdle()) await Bun.sleep(500);
    return !this.isStopping;
  }

  private async runMaintenance() {
    if (!(await this.waitForIdle())) return;
    this.cachedReport = this.readStorageReport();
    const beforeMaintenance = await this.cachedReport;
    if (!(await this.waitForIdle())) return;
    if (await this.runWorkerMaintenance())
      await this.saveCompletedMaintenance(beforeMaintenance);
    else this.cachedReport = undefined;
    this.progressState = { phase: "idle" };
  }

  private runWorkerMaintenance() {
    return new Promise<boolean>((resolve, reject) => {
      const worker = (this.maintenanceWorker = storageWorker());
      worker.onmessage = ({ data: message }) => {
        if (message.type === "progress") {
          if (!this.isIdle()) this.progressState = { phase: "waiting" };
          void this.waitForIdle().then((canContinue) => {
            if (!canContinue || this.maintenanceWorker !== worker) return;
            this.progressState = {
              phase: message.phase,
              progress: message.progress,
            };
            worker.postMessage({ type: "permit" });
          }, reject);
        } else if (message.type === "done") resolve(message.ran);
        else reject(new Error(message.error));
      };
      worker.onerror = (error) => {
        error.preventDefault();
        reject(new Error(error.message));
      };
      worker.postMessage({ type: "maintenance", path: this.databasePath });
    }).finally(() => {
      this.maintenanceWorker?.terminate();
      this.maintenanceWorker = undefined;
    });
  }

  private async saveCompletedMaintenance(beforeMaintenance: StorageReport) {
    const afterMaintenance = await measureStorage(this.databasePath);
    const reclaimedBytes = Object.keys(afterMaintenance).reduce(
      (total, key) => {
        const category = key as keyof typeof afterMaintenance;
        return (
          total + beforeMaintenance.sizes[category] - afterMaintenance[category]
        );
      },
      0,
    );
    const last = {
      at: new Date().toISOString(),
      bytes: Math.max(0, reclaimedBytes),
    };
    const temporaryReportPath = this.reportPath + "." + crypto.randomUUID();
    await writeFile(temporaryReportPath, JSON.stringify(last), { mode: 0o600 });
    await rename(temporaryReportPath, this.reportPath);
    this.reportMeasuredAt = Date.now();
    this.cachedReport = Promise.resolve({ sizes: afterMaintenance, last });
  }

  async stop() {
    this.isStopping = true;
    clearTimeout(this.scheduledRun);
    this.maintenanceWorker?.postMessage({ type: "stop" });
    await this.activeRun;
  }
}
