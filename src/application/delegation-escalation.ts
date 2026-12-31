import { nextTier } from "../domain/models/outcomes";
import { tierRank } from "../domain/models/select";
import { agentLabel } from "../domain/agent-identity";
import { hasReplacementTask, selectTaskRoute } from "./delegation-routing";
import type { Task, TaskOutcome } from "../domain/types";
import { type DelegationContext } from "./delegation";
import { spawn } from "./delegation-spawn";

export async function escalate(
  coordinator: DelegationContext,
  task: Task,
  outcome?: TaskOutcome,
): Promise<void> {
  if (!outcome || !canEscalate(coordinator, task)) return;
  const tier = nextTier(task, outcome, escalationDepth(coordinator, task));
  if (!tier || !task.task) return;
  const pinned = {
    engine: task.routeInput?.engine,
    avoid: task.routeInput?.avoid,
    avoidFamilies: task.routeInput?.avoidFamilies,
  };
  const previewRoute = selectTaskRoute(
    coordinator,
    { ...pinned, task: task.task, tier, isolated: task.isolated, machineId: task.requestedMachineId },
    task.engine,
  );
  if (!isStrongerTier(task, previewRoute?.tier)) return;
  const parent = escalationParent(coordinator, task);
  if (!parent) return;
  try {
    const next = await spawn(
      coordinator,
      parent,
      {
        ...pinned,
        task: task.task,
        tier,
        editing: task.editing,
        rootId: task.rootId,
        timeoutMs: task.timeoutMs,
        contextTaskIds: task.contextTaskIds,
        requiresApplied: task.requiresApplied,
        writePaths: task.writePaths,
        group: task.group,
        prompt: `${task.prompt}\n\nA cheaper attempt (${agentLabel(task)}) failed: ${outcome.reason}. Start again from the current files.`,
      },
      { escalatedFrom: task.id },
    );
    task.escalatedTo = next.id;
    coordinator.saveTask(task);
  } catch {}
}

function canEscalate(coordinator: DelegationContext, task: Task) {
  if (task.sshDirectory || task.state === "unknown" || task.infrastructureFailure) return false;
  if (!coordinator.autoEscalate || coordinator.closing) return false;
  return !hasReplacementTask(coordinator, task) && !coordinator.actors.get(task.id)?.stopRequested;
}

function escalationDepth(coordinator: DelegationContext, task: Task) {
  let depth = 0;
  for (
    let attempt: Task | undefined = task;
    attempt?.escalatedFrom;
    attempt = coordinator.tasks.find(
      (earlier) => earlier.id === attempt!.escalatedFrom,
    )
  )
    depth++;
  return depth;
}

function isStrongerTier(task: Task, tier: Task["routeTier"]) {
  return !!tier && !!task.routeTier && tierRank[tier] > tierRank[task.routeTier];
}

function escalationParent(coordinator: DelegationContext, task: Task): string | undefined {
  const live = coordinator.actors.get(task.parentId);
  const canDelegate =
    live &&
    (live.depth > 0 ||
      live === coordinator.main ||
      live === coordinator.attendant);
  if (canDelegate) return live.id;
  return task.depth === 1 ? coordinator.main.id : undefined;
}
