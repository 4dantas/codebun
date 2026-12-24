import type { HostPressure, HostPressureKind, HostPressureSeverity } from "../../contracts/protocol";

const GIBIBYTE = 1024 ** 3;

export const MEMORY_WARNING_FRACTION = 0.1;
export const MEMORY_CRITICAL_FRACTION = 0.05;
export const MEMORY_WARNING_FLOOR_BYTES = 2 * GIBIBYTE;
export const MEMORY_CRITICAL_FLOOR_BYTES = 1 * GIBIBYTE;
export const MEMORY_STALL_WARNING_PERCENT = 20;
export const MEMORY_STALL_CRITICAL_PERCENT = 40;
export const CPU_STALL_WARNING_PERCENT = 60;
export const CPU_STALL_CRITICAL_PERCENT = 85;
export const IO_STALL_WARNING_PERCENT = 40;
export const IO_STALL_CRITICAL_PERCENT = 70;

export interface StallReading {
  someAverage10: number;
  fullAverage10: number;
}

export interface AgentUsageReading {
  actorId: string;
  memoryBytes: number;
  cpuPercent: number;
  builds?: number;
  memoryKills?: number;
}

export interface HostReading {
  memoryAvailableBytes: number | null;
  memoryTotalBytes: number | null;
  memoryStall: StallReading | null;
  cpuStall: StallReading | null;
  ioStall: StallReading | null;
}

const SEVERITY_ORDER: HostPressureSeverity[] = ["warning", "critical"];

const worseOf = (left: HostPressureSeverity, right: HostPressureSeverity) =>
  SEVERITY_ORDER.indexOf(left) >= SEVERITY_ORDER.indexOf(right) ? left : right;

function severityByLevel(level: number, warningAt: number, criticalAt: number) {
  if (level >= criticalAt) return "critical";
  if (level >= warningAt) return "warning";
  return undefined;
}

function availableMemorySeverity({ memoryAvailableBytes, memoryTotalBytes }: HostReading) {
  if (memoryAvailableBytes === null || memoryTotalBytes === null) return undefined;
  if (memoryAvailableBytes < Math.max(memoryTotalBytes * MEMORY_CRITICAL_FRACTION, MEMORY_CRITICAL_FLOOR_BYTES)) return "critical";
  if (memoryAvailableBytes < Math.max(memoryTotalBytes * MEMORY_WARNING_FRACTION, MEMORY_WARNING_FLOOR_BYTES)) return "warning";
  return undefined;
}

export function memorySeverity(reading: HostReading) {
  const byStall = reading.memoryStall
    ? severityByLevel(reading.memoryStall.fullAverage10, MEMORY_STALL_WARNING_PERCENT, MEMORY_STALL_CRITICAL_PERCENT)
    : undefined;
  return strongest([availableMemorySeverity(reading), byStall]);
}

function strongest(severities: (HostPressureSeverity | undefined)[]) {
  return severities.reduce<HostPressureSeverity | undefined>(
    (current, next) => (next === undefined ? current : current === undefined ? next : worseOf(current, next)),
    undefined,
  );
}

export function pickHeaviestAgent(agents: AgentUsageReading[], kinds: HostPressureKind[]) {
  const isProcessorBound = kinds.every((kind) => kind === "cpu" || kind === "io");
  const weight = (agent: AgentUsageReading) => (isProcessorBound ? agent.cpuPercent : agent.memoryBytes);
  return agents.reduce<AgentUsageReading | undefined>(
    (heaviest, agent) => (!heaviest || weight(agent) > weight(heaviest) ? agent : heaviest),
    undefined,
  );
}

export type ClassifiedPressure = Omit<HostPressure, "heaviestAgent"> & { heaviest: AgentUsageReading | null };

export function classifyHostPressure(reading: HostReading, agents: AgentUsageReading[]): ClassifiedPressure | null {
  const found: { kind: HostPressureKind; severity: HostPressureSeverity }[] = [];
  const memory = memorySeverity(reading);
  if (memory) found.push({ kind: "memory", severity: memory });
  const cpu = reading.cpuStall && severityByLevel(reading.cpuStall.someAverage10, CPU_STALL_WARNING_PERCENT, CPU_STALL_CRITICAL_PERCENT);
  if (cpu) found.push({ kind: "cpu", severity: cpu });
  const io = reading.ioStall && severityByLevel(reading.ioStall.fullAverage10, IO_STALL_WARNING_PERCENT, IO_STALL_CRITICAL_PERCENT);
  if (io) found.push({ kind: "io", severity: io });
  if (!found.length) return null;
  found.sort((left, right) => SEVERITY_ORDER.indexOf(right.severity) - SEVERITY_ORDER.indexOf(left.severity));
  const kinds = found.map((entry) => entry.kind);
  return {
    kinds,
    severity: found[0]!.severity,
    memoryAvailableBytes: reading.memoryAvailableBytes,
    memoryTotalBytes: reading.memoryTotalBytes,
    heaviest: pickHeaviestAgent(agents, kinds) ?? null,
  };
}

export function parseMemoryInfo(text: string) {
  const kilobytes = (key: string) => {
    const matched = text.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m"))?.[1];
    return matched === undefined ? null : Number(matched) * 1024;
  };
  return { availableBytes: kilobytes("MemAvailable"), totalBytes: kilobytes("MemTotal") };
}

export function parseStall(text: string): StallReading | null {
  const average10 = (kind: "some" | "full") => {
    const matched = text.match(new RegExp(`^${kind} avg10=([\\d.]+)`, "m"))?.[1];
    return matched === undefined ? 0 : Number(matched);
  };
  return /^some /m.test(text) ? { someAverage10: average10("some"), fullAverage10: average10("full") } : null;
}

export function parseProcessStat(text: string) {
  const afterName = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const parentPid = Number(afterName[1]);
  const ticks = Number(afterName[11]) + Number(afterName[12]);
  return Number.isFinite(parentPid) && Number.isFinite(ticks) ? { parentPid, ticks } : null;
}

export function parseResidentBytes(statusText: string) {
  const kilobytes = statusText.match(/^VmRSS:\s+(\d+) kB$/m)?.[1];
  return kilobytes === undefined ? 0 : Number(kilobytes) * 1024;
}

export function collectDescendants(rootPid: number, childrenOf: Map<number, number[]>) {
  const members = [rootPid];
  for (let next = 0; next < members.length; next++) members.push(...(childrenOf.get(members[next]!) ?? []));
  return members;
}
