import type { run } from "../../../../src/adapters/process/process";
import type { TaskResourceLimits } from "../../../../src/domain/execution-settings";

const PROBE_TIMEOUT_MS = 30_000;
const SYSTEM_AND_PROXY_RESERVE_MIB = 1024;
const BYTES_PER_MIB = 1024 * 1024;
const DEFAULT_TASK_BUDGET = { cpu: 4, memoryMiB: 4096, diskGiB: 20 };

export function estimateTaskResources(limits: TaskResourceLimits) {
  return {
    cpu: limits.cpu ?? DEFAULT_TASK_BUDGET.cpu,
    memoryMiB: limits.memoryMiB ?? DEFAULT_TASK_BUDGET.memoryMiB,
    diskGiB: limits.diskGiB ?? DEFAULT_TASK_BUDGET.diskGiB,
  };
}

async function readPodmanCapacity(execute: typeof run) {
  const response = await execute(
    ["podman", "info", "--format", "{{.Host.CPUs}} {{.Host.MemTotal}}"],
    { timeoutMs: PROBE_TIMEOUT_MS },
  );
  if (
    !response ||
    response.code !== 0 ||
    response.timedOut ||
    response.truncated
  )
    return;
  const reported = /^(\d+) (\d+)$/.exec(response.stdout.toString().trim());
  if (!reported) return;
  const cpus = Number(reported[1]);
  const totalMiB = Math.floor(Number(reported[2]) / BYTES_PER_MIB);
  if (cpus > 0 && totalMiB > 0) return { cpus, totalMiB };
}

export async function fitExecutorLimits(
  limits: TaskResourceLimits,
  execute: typeof run,
): Promise<TaskResourceLimits> {
  const { cpu, memoryMiB, diskGiB } = limits;
  if (cpu === null && memoryMiB === null) return { cpu, memoryMiB, diskGiB };
  const capacity = await readPodmanCapacity(execute).catch(() => undefined);
  if (!capacity) return { cpu, memoryMiB, diskGiB };
  const { cpus, totalMiB } = capacity;
  const reservedMiB = Math.min(
    SYSTEM_AND_PROXY_RESERVE_MIB,
    Math.ceil(totalMiB / 2),
  );
  return {
    cpu: cpu === null ? null : Math.min(cpu, cpus),
    memoryMiB:
      memoryMiB === null
        ? null
        : Math.min(memoryMiB, Math.max(1, totalMiB - reservedMiB)),
    diskGiB,
  };
}
