import { ScopeMemory } from "./scope-memory";
import { activeBuilds, setBuildPressure } from "../../../../src/adapters/process/build-budget";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { killAgentProcessesOf, runningAgentProcesses } from "../../../../src/ports/agent-processes";
import type { EngineId } from "../../../../src/domain/types";
import type { HostPressure } from "../../contracts/protocol";
import {
  classifyHostPressure,
  collectDescendants,
  memorySeverity,
  parseMemoryInfo,
  parseProcessStat,
  parseResidentBytes,
  parseStall,
  type AgentUsageReading,
  type HostReading,
} from "./host-pressure";

export const PRESSURE_SAMPLE_INTERVAL_MS = 5000;
export const FORCE_STOP_GRACE_MS = 10000;
const CLOCK_TICKS_PER_SECOND = 100;
const NUMERIC_DIRECTORY = /^\d+$/;

export interface DescribedAgent {
  sessionId: string;
  name: string;
  engine: EngineId;
  model?: string;
}

export interface HostPressureMonitorPorts {
  emit(pressure: HostPressure | null): void;
  describeAgent(actorId: string): DescribedAgent | undefined;
  interruptAgent(actorId: string): Promise<void>;
  sampleResources?(agents: AgentUsageReading[], isCritical: boolean): void;
  procDirectory?: string;
}

export class HostPressureMonitor {
  private timer?: ReturnType<typeof setInterval>;
  private lastEmitted = "null";
  private previousTicks = new Map<number, number>();
  private previousSampleAt = 0;
  private isSampling = false;
  private readonly scopeMemory = new ScopeMemory();

  constructor(private ports: HostPressureMonitorPorts) {}

  start() {
    if (this.timer || process.platform !== "linux") return;
    this.timer = setInterval(() => void this.sample(), PRESSURE_SAMPLE_INTERVAL_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.ports.sampleResources?.([], false);
  }

  async stopAgent(actorId: string) {
    const isRunning = runningAgentProcesses().some((entry) => entry.actorId === actorId);
    if (!isRunning) return;
    await this.ports.interruptAgent(actorId).catch(() => {});
    setTimeout(() => killAgentProcessesOf(actorId), FORCE_STOP_GRACE_MS).unref();
  }

  async sample() {
    if (this.isSampling) return;
    this.isSampling = true;
    try {
      const running = runningAgentProcesses();
      if (!running.length) {
        this.ports.sampleResources?.([], false);
        setBuildPressure(false);
        return this.publish(null);
      }
      const agents = await this.readAgentUsage(running);
      const reading = await this.readHost();
      const classified = classifyHostPressure(reading, agents);
      this.publish(classified && this.describe(classified));
      const isCritical = classified?.severity === "critical";
      setBuildPressure(memorySeverity(reading) === "critical");
      this.ports.sampleResources?.(agents, isCritical);
    } catch {
      this.publish(null);
    } finally {
      this.isSampling = false;
    }
  }

  private describe(classified: NonNullable<ReturnType<typeof classifyHostPressure>>): HostPressure {
    const { heaviest, ...rest } = classified;
    const described = heaviest && this.ports.describeAgent(heaviest.actorId);
    return {
      ...rest,
      heaviestAgent:
        heaviest && described
          ? { ...described, actorId: heaviest.actorId, memoryBytes: heaviest.memoryBytes, cpuPercent: heaviest.cpuPercent }
          : null,
    };
  }

  private publish(pressure: HostPressure | null) {
    const serialized = JSON.stringify(pressure);
    if (serialized === this.lastEmitted) return;
    this.lastEmitted = serialized;
    this.ports.emit(pressure);
  }

  private get procDirectory() {
    return this.ports.procDirectory ?? "/proc";
  }

  private async readHost(): Promise<HostReading> {
    const read = (file: string) => readFile(join(this.procDirectory, file), "utf8").catch(() => undefined);
    const [memoryInfo, memoryStall, cpuStall, ioStall] = await Promise.all([
      read("meminfo"),
      read("pressure/memory"),
      read("pressure/cpu"),
      read("pressure/io"),
    ]);
    const memory = memoryInfo ? parseMemoryInfo(memoryInfo) : { availableBytes: null, totalBytes: null };
    return {
      memoryAvailableBytes: memory.availableBytes,
      memoryTotalBytes: memory.totalBytes,
      memoryStall: memoryStall ? parseStall(memoryStall) : null,
      cpuStall: cpuStall ? parseStall(cpuStall) : null,
      ioStall: ioStall ? parseStall(ioStall) : null,
    };
  }

  private async readAgentUsage(running: { rootPid: number; actorId: string }[]): Promise<AgentUsageReading[]> {
    const now = Date.now();
    const elapsedSeconds = Math.max((now - this.previousSampleAt) / 1000, 0.001);
    const ticksByPid = new Map<number, number>();
    const childrenOf = new Map<number, number[]>();
    const entries = (await readdir(this.procDirectory)).filter((name) => NUMERIC_DIRECTORY.test(name));
    await Promise.all(
      entries.map(async (name) => {
        const stat = await readFile(join(this.procDirectory, name, "stat"), "utf8").catch(() => undefined);
        const parsed = stat ? parseProcessStat(stat) : null;
        if (!parsed) return;
        ticksByPid.set(Number(name), parsed.ticks);
        childrenOf.set(parsed.parentPid, [...(childrenOf.get(parsed.parentPid) ?? []), Number(name)]);
      }),
    );
    const kills = await this.scopeMemory.sample(this.procDirectory, running.map((agent) => agent.rootPid));
    const builds = activeBuilds();
    const usageByActor = new Map<string, AgentUsageReading>();
    for (const { rootPid, actorId } of running) {
      const members = collectDescendants(rootPid, childrenOf).filter((pid) => ticksByPid.has(pid));
      const memory = await Promise.all(
        members.map((pid) => readFile(join(this.procDirectory, String(pid), "status"), "utf8").then(parseResidentBytes, () => 0)),
      );
      const ticks = members.reduce((total, pid) => total + this.ticksSince(pid, ticksByPid), 0);
      const usage = usageByActor.get(actorId) ?? { actorId, memoryBytes: 0, cpuPercent: 0 };
      const observed = kills.get(rootPid);
      if (observed !== undefined) usage.memoryKills = (usage.memoryKills ?? 0) + observed;
      usage.builds = (usage.builds ?? 0) + members.filter((pid) => builds.has(pid)).length;
      usage.memoryBytes += memory.reduce((total, bytes) => total + bytes, 0);
      usage.cpuPercent += this.previousSampleAt ? (ticks / CLOCK_TICKS_PER_SECOND / elapsedSeconds) * 100 : 0;
      usageByActor.set(actorId, usage);
    }
    this.previousTicks = ticksByPid;
    this.previousSampleAt = now;
    return [...usageByActor.values()];
  }

  private ticksSince(pid: number, ticksByPid: Map<number, number>) {
    const previous = this.previousTicks.get(pid);
    return previous === undefined ? 0 : Math.max((ticksByPid.get(pid) ?? 0) - previous, 0);
  }
}
