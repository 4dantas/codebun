import {
  availableParallelism,
  cpus as processors,
  freemem,
  loadavg,
  homedir,
} from "node:os";
import { statfsSync } from "node:fs";

const bytesPerMiB = 1024 ** 2;
const hostTools = [
  "codex",
  "claude",
  "opencode",
  "git",
  "bun",
  "node",
  "npm",
  "python3",
  "cargo",
  "go",
  "docker",
  "podman",
  "nvidia-smi",
  "java",
  "dotnet",
  "clang",
];

export function hostResources() {
  const parallelism = availableParallelism();
  const cpus =
    Number.isFinite(parallelism) && parallelism > 0
      ? parallelism
      : Math.max(1, processors().length);
  const load = loadavg()[0] / cpus;
  let freeDiskMiB: number | undefined;
  try {
    const storage = statfsSync(homedir());
    freeDiskMiB = Math.floor((storage.bavail * storage.bsize) / bytesPerMiB);
  } catch {}
  return {
    cpus,
    load: Number.isFinite(load) && load >= 0 ? load : undefined,
    freeMiB: Math.floor(freemem() / bytesPerMiB),
    freeDiskMiB,
    tools: hostTools.filter((tool) => Bun.which(tool)),
    recovery: true,
  };
}
