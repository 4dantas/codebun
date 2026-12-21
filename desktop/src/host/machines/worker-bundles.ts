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

function workerName(action: MachineRequest["action"]): WorkerName {
  switch (action) {
    case "probe":
    case "prepare":
      return "ssh-probe-worker";
    case "workInDirectory":
      return "ssh-directory-worker";
    case "recover":
    case "cancel":
      return "ssh-receipt-worker";
    case "agents":
    case "installAgent":
    case "installRtk":
      return "ssh-agents-worker";
    case "browser":
    case "display":
      return "ssh-browser-worker";
    default:
      return "ssh-worker";
  }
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
