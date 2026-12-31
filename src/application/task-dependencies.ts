import { terminalStates, type Task } from "../domain/types";
import { t } from "../i18n/core";
import type { DelegationContext } from "./delegation";

export const maxAppliedDependencies = 32;

export function dependencyStatus(coordinator: DelegationContext, task: Task) {
  for (const id of task.dependsOn ?? []) {
    let dependency = coordinator.tasks.find((candidate) => candidate.id === id);
    while (dependency?.escalatedTo) {
      const replacement = dependency.escalatedTo;
      dependency = coordinator.tasks.find(
        (candidate) => candidate.id === replacement,
      );
    }
    if (!dependency) return "failed";
    if (
      !terminalStates.includes(dependency.state) ||
      coordinator.actors.get(dependency.id)?.busy
    )
      return "waiting";
    if (
      dependency.state !== "completed" ||
      dependency.outcome?.verdict === "failure"
    )
      return "failed";
  }
  return "ready";
}

function canStillDeliver(task: Task) {
  if (!task.editing || task.state === "cancelled" || task.state === "failed") return false;
  if (task.discarded) return false;
  return task.state !== "completed" || !!task.changeSet?.patch;
}

function isSuccessorOf(candidate: Task, task: Task) {
  return candidate.id === task.escalatedTo ||
    candidate.retryOf === task.id ||
    candidate.escalatedFrom === task.id;
}

function findReplacementId(
  tasks: readonly Task[],
  task: Task,
): string | undefined {
  const isApplied = task.changeSet?.status === "applied";
  const replacement = tasks
    .filter((candidate) => !isApplied || canStillDeliver(candidate))
    .filter((candidate) => isSuccessorOf(candidate, task))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  return replacement?.id ?? (isApplied ? undefined : task.escalatedTo);
}

export function appliedDependencyError(
  tasks: readonly Task[],
  {
    id,
    rootId,
    requiresApplied,
    sshDirectory,
  }: Pick<Task, "rootId" | "requiresApplied" | "sshDirectory"> & {
    id?: string;
  },
  canAccess: (taskId: string) => boolean = () => true,
): string | undefined {
  if (requiresApplied === undefined) return;
  if (
    !Array.isArray(requiresApplied) ||
    requiresApplied.length > maxAppliedDependencies ||
    requiresApplied.some(
      (taskId) => typeof taskId !== "string" || !taskId.trim(),
    )
  )
    return t("mcp.invalidToolInput");
  if (sshDirectory && requiresApplied.length)
    return "requires_applied is unavailable for direct SSH directory tasks.";
  const prerequisites = id
    ? tasks.filter((candidate) => candidate.id !== id)
    : tasks;
  for (const taskId of new Set(requiresApplied)) {
    const error = checkAppliedDependency(prerequisites, {
      taskId,
      rootId,
      canAccess,
    });
    if (error) return error;
  }
}

function checkAppliedDependency(
  tasks: readonly Task[],
  {
    taskId,
    rootId,
    canAccess,
  }: { taskId: string; rootId: string; canAccess: (taskId: string) => boolean },
): string | undefined {
  const visited = new Set<string>();
  let dependencyId = taskId;
  while (!visited.has(dependencyId)) {
    const dependency = tasks.find((candidate) => candidate.id === dependencyId);
    if (!dependency || !canAccess(dependency.id)) return t("core.taskNotFound");
    if (dependency.rootId !== rootId)
      return `requires_applied: task ${dependency.id} must use the same workspace root.`;
    const replacementId = findReplacementId(tasks, dependency);
    if (!replacementId) {
      if (dependency.changeSet?.status === "applied") return;
      return `requires_applied: task ${dependency.id} has no applied changes. Use review_changes and apply_changes before calling spawn_agent.`;
    }
    visited.add(dependencyId);
    dependencyId = replacementId;
  }
  return t("core.taskNotFound");
}
