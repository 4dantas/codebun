import { join } from "node:path";
import { existsSync } from "node:fs";
import type { Metrics, MetricsFilter } from "../../../src/domain/metrics";

export function storageWorker() {
  const bundle = join(import.meta.dir, "storage-worker.js");
  return new Worker(existsSync(bundle) ? bundle : join(import.meta.dir, "storage-worker.ts"));
}

export function readMetricsInWorker(path: string, filter?: MetricsFilter): Promise<Metrics> {
  return new Promise((resolve, reject) => {
    const worker = storageWorker();
    const finish = () => worker.terminate();
    worker.onmessage = ({ data }) => {
      if (data.type === "metrics") resolve(data.metrics as Metrics);
      else reject(new Error(data.error));
      finish();
    };
    worker.onerror = (error) => {
      error.preventDefault();
      reject(new Error(error.message));
      finish();
    };
    worker.postMessage({ type: "metrics", path, filter });
  });
}
