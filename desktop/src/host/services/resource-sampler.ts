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

export function createResourceSampler(locate: (actorId: string) => AgentLocation | undefined) {
  const pending = new Map<string, ProjectUsage>();

  function flush(key: string, { coordinator, ...usage }: ProjectUsage) {
    pending.delete(key);
    recordPerformance(coordinator, { kind: "resources", ...usage });
  }

  return (agents: AgentUsageReading[], isCritical: boolean) => {
    const samples = new Map<string, { bytes: number; builds: number }>();
    for (const agent of agents) {
      const found = locate(agent.actorId);
      if (!found) continue;
      const { coordinator, actor } = found;
      const projectId = actor.task?.rootId ?? coordinator.conversation.workspace.activeRootId;
      const key = JSON.stringify([coordinator.store.path, projectId]);
      const totals = samples.get(key) ?? { bytes: 0, builds: 0 };
      totals.bytes += agent.memoryBytes;
      totals.builds += agent.builds ?? 0;
      samples.set(key, totals);
      const usage: ProjectUsage = pending.get(key) ?? {
        coordinator, projectId, peakBytes: 0, peakBuilds: 0, samples: 0, critical: 0,
      };
      if (agent.memoryKills !== undefined) usage.memoryKills = (usage.memoryKills ?? 0) + agent.memoryKills;
      pending.set(key, { ...usage, coordinator });
    }
    for (const [key, usage] of pending) {
      const totals = samples.get(key);
      if (totals) {
        usage.samples++;
        if (isCritical) usage.critical++;
        usage.peakBytes = Math.max(usage.peakBytes, totals.bytes);
        usage.peakBuilds = Math.max(usage.peakBuilds, totals.builds);
      }
      if (!totals || usage.samples >= SAMPLES_PER_MINUTE) flush(key, usage);
    }
  };
}
