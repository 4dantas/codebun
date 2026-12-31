import type { LocalCoordinator } from "../../../../src/composition/local-coordinator";
import { recordPerformance } from "../../../../src/application/performance";
import type { AgentUsageReading } from "./host-pressure";

const SAMPLES_PER_MINUTE = 12;

interface ProjectUsage {
  coordinator: LocalCoordinator;
  projectId: string;
  peakBytes: number;
  peakBuilds: number;
  memoryKills?: number;
  samples: number;
  critical: number;
}

interface AgentLocation {
  coordinator: LocalCoordinator;
  actor: { task?: { rootId: string } };
}

type AgentLocator = (actorId: string) => AgentLocation | undefined;

interface ResourceTotals {
  bytes: number;
  builds: number;
}

function addAgentUsage(
  agent: AgentUsageReading,
  { coordinator, actor }: AgentLocation,
  round: { samples: Map<string, ResourceTotals>; pending: Map<string, ProjectUsage> },
) {
  const projectId = actor.task?.rootId ?? coordinator.conversation.workspace.activeRootId;
  const key = JSON.stringify([coordinator.store.path, projectId]);
  const totals = round.samples.get(key) ?? { bytes: 0, builds: 0 };
  totals.bytes += agent.memoryBytes;
  totals.builds += agent.builds ?? 0;
  round.samples.set(key, totals);
  const usage: ProjectUsage = round.pending.get(key) ?? {
    coordinator, projectId, peakBytes: 0, peakBuilds: 0, samples: 0, critical: 0,
  };
  if (agent.memoryKills !== undefined) usage.memoryKills = (usage.memoryKills ?? 0) + agent.memoryKills;
  round.pending.set(key, { ...usage, coordinator });
}

function recordSample(usage: ProjectUsage, totals: ResourceTotals, isCritical: boolean) {
  usage.samples++;
  if (isCritical) usage.critical++;
  usage.peakBytes = Math.max(usage.peakBytes, totals.bytes);
  usage.peakBuilds = Math.max(usage.peakBuilds, totals.builds);
}

export function createResourceSampler(locate: AgentLocator) {
  const pending = new Map<string, ProjectUsage>();

  function flush(key: string, { coordinator, ...usage }: ProjectUsage) {
    pending.delete(key);
    recordPerformance(coordinator, { kind: "resources", ...usage });
  }

  return (agents: AgentUsageReading[], isCritical: boolean) => {
    const samples = new Map<string, ResourceTotals>();
    for (const agent of agents) {
      const found = locate(agent.actorId);
      if (found) addAgentUsage(agent, found, { samples, pending });
    }
    for (const [key, usage] of pending) {
      const totals = samples.get(key);
      if (totals) recordSample(usage, totals, isCritical);
      if (!totals || usage.samples >= SAMPLES_PER_MINUTE) flush(key, usage);
    }
  };
}
