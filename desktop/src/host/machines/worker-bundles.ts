import { join } from "node:path";
import type { MachineRequest } from "./requests";

type WorkerName =
  | "ssh-worker"
  | "ssh-directory-worker"
  | "ssh-probe-worker"
  | "ssh-browser-worker"
  | "ssh-receipt-worker"
  | "ssh-agents-worker";
const bundles = new Map<WorkerName, Promise<string>>();

const WORKER_NAMES: Partial<Record<MachineRequest["action"], WorkerName>> = {
  probe: "ssh-probe-worker",
  prepare: "ssh-probe-worker",
  workInDirectory: "ssh-directory-worker",
  recover: "ssh-receipt-worker",
  cancel: "ssh-receipt-worker",
  agents: "ssh-agents-worker",
  installAgent: "ssh-agents-worker",
  installRtk: "ssh-agents-worker",
  browser: "ssh-browser-worker",
  display: "ssh-browser-worker",
};

function workerName(action: MachineRequest["action"]): WorkerName {
  return WORKER_NAMES[action] ?? "ssh-worker";
}

async function workerSource(name: WorkerName) {
  if (!import.meta.path.endsWith(".ts"))
    return Bun.file(join(import.meta.dir, name + ".js")).arrayBuffer();
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, name + ".ts")],
    target: "bun",
    minify: true,
  });
  if (!build.success || !build.outputs[0])
    throw new Error("Missing SSH worker");
  return build.outputs[0].arrayBuffer();
}

export function workerLine(action: MachineRequest["action"]) {
  const name = workerName(action);
  const cached = bundles.get(name);
  if (cached) return cached;
  const line = workerSource(name)
    .then(
      (source) =>
        Buffer.from(Bun.gzipSync(new Uint8Array(source))).toString("base64") +
        "\n",
    )
    .catch((failure) => {
      bundles.delete(name);
      throw failure;
    });
  bundles.set(name, line);
  return line;
}
