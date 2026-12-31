import type { Mode } from "../domain/types";
import { readAgentAccounts } from "./agent-accounts";
import type { Coordinator } from "./coordinator";
import { suggestedEditors } from "./delegation-capacity";
import { orchestrationGuide } from "./orchestration-guide";

const delegationUsageMaxAgeMs = 5 * 60 * 1000;

export function refreshDelegationUsage(coordinator: Coordinator) {
  if (canDelegateOnItsOwn(coordinator) && coordinator.usageBoard.isOlderThan(delegationUsageMaxAgeMs))
    void coordinator.refreshUsage(true).catch(() => {});
}

function canDelegateOnItsOwn(coordinator: Coordinator) {
  const hasRoomToDelegate = coordinator.maxActors > 1 && coordinator.maxDepth > 0;
  return coordinator.autoDelegate && coordinator.delegationDefault() === "auto" &&
    hasRoomToDelegate && coordinator.availableEngines().length > 1;
}

export function describeOrchestration(
  coordinator: Coordinator,
  mode: Mode,
  outcomeSummary: () => string,
) {
  const accounts = readAgentAccounts(coordinator.store);
  return orchestrationGuide(mode, {
    suggestedEditors: suggestedEditors(coordinator.maxActors - 1, coordinator.tasks, coordinator.usage, coordinator.conversation.goal),
    accountTag: engine => accounts.find(account => account.id === engine)?.tag,
    maxActors: coordinator.maxActors,
    maxDepth: coordinator.maxDepth,
    autoDelegate: coordinator.autoDelegate,
    autoEscalate: coordinator.autoEscalate,
    remoteMachines: remoteMachines(coordinator),
    preferred: coordinator.delegationDefault(),
    outcomeSummary,
    routeCandidates: (preferred) =>
      coordinator.routeCandidates(preferred === "auto" ? coordinator.main.engine : preferred),
    capacityLabel: (engine) => coordinator.usageBoard.capacity.get(engine)?.label,
    allowedModels: (engine) => coordinator.allowedModels(engine),
  });
}

function remoteMachines(coordinator: Coordinator) {
  return coordinator.machines?.list().filter(machine=>machine.enabled).slice(0,12).map(({id,health,freeSlots,directAllowed,assignment})=>({
    id,status:health?.status??"unknown",engines:health?.engines,freeSlots,directAllowed,assignment,
  }));
}
