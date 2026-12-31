export interface AutopilotMemory {
  totalMiB: number;
  availableMiB: number;
}

const MINIMUM_RESERVE_MIB = 4096;
const RESERVE_FRACTION = 0.25;
const LOW_RESERVE_FRACTION = 0.5;
const KIB_PER_MIB = 1024;

function memoryReserveMiB(memory: AutopilotMemory) {
  return Math.max(MINIMUM_RESERVE_MIB, memory.totalMiB * RESERVE_FRACTION);
}

export function findAutopilotMemoryRefusal(memory: AutopilotMemory, memoryLimitMiB: number) {
  const neededMiB = Math.ceil(memoryLimitMiB + memoryReserveMiB(memory));
  if (memory.availableMiB < neededMiB)
    return { reason: "memory" as const, availableMiB: Math.floor(memory.availableMiB), neededMiB };
}

export function isAutopilotMemoryLow(memory: AutopilotMemory) {
  return memory.availableMiB < memoryReserveMiB(memory) * LOW_RESERVE_FRACTION;
}

export function parseLinuxMemory(memoryInfo: string): AutopilotMemory {
  const totalKiB = Number(/^MemTotal:[ \t]+(\d+)[ \t]+kB$/m.exec(memoryInfo)?.[1]);
  const availableKiB = Number(/^MemAvailable:[ \t]+(\d+)[ \t]+kB$/m.exec(memoryInfo)?.[1]);
  if (!Number.isSafeInteger(totalKiB) || totalKiB <= 0 ||
      !Number.isSafeInteger(availableKiB) || availableKiB > totalKiB)
    throw new Error("Could not read host memory");
  return { totalMiB: totalKiB / KIB_PER_MIB, availableMiB: availableKiB / KIB_PER_MIB };
}
