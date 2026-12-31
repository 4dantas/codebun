import { appliedDependencyError, dependencyStatus } from "./task-dependencies";
import { orderedQueue } from "./delegation-capacity";
import { t } from "../i18n/core";
import { exhaustedLimit, limitReachedNotice } from "./goal-verification";
import type { Actor } from "./actor";
import { agentName } from "../domain/agent-identity";
import { evaluateTaskOutcome } from "./delegation-routing";
import type { Task } from "../domain/types";
import { terminalStates } from "../domain/types";
import { type DelegationContext } from "./delegation";
import { interruptTask } from "./delegation-control";
import { report } from "./delegation-report";
import { runTask } from "./delegation-run";

export function exhaustedGoalLimit(coordinator: DelegationContext) {
  const { mode, goal } = coordinator.conversation;
  return mode === "goal" && goal?.status === "active"
    ? exhaustedLimit(goal)
    : undefined;
}

export async function startQueuedTasks(
  coordinator: DelegationContext,
): Promise<void> {
  if (coordinator.pumping || coordinator.closing) return;
  coordinator.pumping = true;
  try {
    while (!coordinator.closing) {
      const unsupportedTask = nextUnsupportedTask(coordinator);
      if (unsupportedTask) {
        await interruptTask(coordinator, unsupportedTask.id);
        report(coordinator, unsupportedTask);
        continue;
      }
      if (!hasFreeDelegateSlot(coordinator)) break;
      const task = nextQueuedTask(coordinator);
      if (!task) break;
      if (!cancelBlockedTask(coordinator, task)) launchDelegate(coordinator, task);
    }
  } finally {
    coordinator.pumping = false;
  }
}

function nextUnsupportedTask(coordinator: DelegationContext) {
  return coordinator.tasks.find(
    (queuedTask) =>
      queuedTask.state === "queued" &&
      (coordinator.maxActors < 2 || queuedTask.depth > coordinator.maxDepth),
  );
}

function hasFreeDelegateSlot(coordinator: DelegationContext) {
  const runningDelegates = [...coordinator.actors.values()].filter(
    (delegate) =>
      delegate.task &&
      !delegate.task.awaitingAuthentication &&
      !terminalStates.includes(delegate.task.state),
  ).length;
  return runningDelegates < coordinator.maxActors - 1;
}

function nextQueuedTask(coordinator: DelegationContext) {
  return orderedQueue(coordinator.tasks, Date.now()).find(
    (candidate) =>
      dependencyStatus(coordinator, candidate) !== "waiting" &&
      coordinator.canStartTask?.(candidate) !== false,
  );
}

function queuedTaskBlocker(coordinator: DelegationContext, task: Task): string | undefined {
  const limit = exhaustedGoalLimit(coordinator);
  const dependencyError = appliedDependencyError(coordinator.tasks, task);
  const hasFailedDependency = dependencyStatus(coordinator, task) === "failed";
  if (limit) return limitReachedNotice(limit);
  if (dependencyError) return dependencyError;
  if (hasFailedDependency) return t("execution.dependencyFailed");
}

function cancelBlockedTask(coordinator: DelegationContext, task: Task): boolean {
  const blocker = queuedTaskBlocker(coordinator, task);
  if (blocker === undefined) return false;
  task.state = "cancelled";
  task.error = blocker;
  coordinator.saveTask(task);
  evaluateTaskOutcome(coordinator, task);
  report(coordinator, task);
  return true;
}

function launchDelegate(coordinator: DelegationContext, task: Task) {
  task.state = "starting";
  coordinator.saveTask(task);
  const actor: Actor = {
    id: task.id,
    name: agentName(task),
    engine: task.engine,
    generation: task.generation,
    depth: task.depth,
    task,
    text: "",
    inbox: [],
    state: "starting",
  };
  coordinator.actors.set(actor.id, actor);
  actor.busy = runTask(coordinator, actor);
}
