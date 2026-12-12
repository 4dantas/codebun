import type { LocalCoordinator as Coordinator } from "../../../../src/composition/local-coordinator";
import type { HostPressure } from "../../contracts/protocol";
import type { HostPressureMonitorPorts } from "./host-pressure-monitor";

export interface HostPressureSources {
  coordinators(): Coordinator[];
  emit(pressure: HostPressure | null): void;
}

export function createHostPressurePorts(sources: HostPressureSources): HostPressureMonitorPorts {
  const findActor = (actorId: string) => {
    for (const coordinator of sources.coordinators()) {
      const actor = coordinator.actors.get(actorId);
      if (actor) return { coordinator, actor };
    }
    return undefined;
  };
  return {
    emit: sources.emit,
    describeAgent(actorId) {
      const found = findActor(actorId);
      if (!found) return undefined;
      const identity = found.coordinator.identity(found.actor);
      return {
        sessionId: found.coordinator.conversation.id,
        name: identity.name,
        engine: identity.engine,
        model: identity.model,
      };
    },
    async interruptAgent(actorId) {
      const found = findActor(actorId);
      if (!found) return;
      const { coordinator, actor } = found;
      if (actor.task) await coordinator.interruptTask(actorId);
      else if (actor === coordinator.main) await coordinator.stopMain();
      else await actor.session?.interrupt();
    },
    workspacePaths: () =>
      sources.coordinators().flatMap((coordinator) => coordinator.conversation.workspace.folders.map((folder) => folder.path)),
  };
}
