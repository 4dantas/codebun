import { reserveEditScope } from "./edit-scope";
import { appliedDependencyError } from "./task-dependencies";
import { sharedReportIds } from "./task-reports";
import { t } from "../i18n/core";
import { taskKinds, tiers } from "../domain/models/types";
import type { Actor } from "./actor";
import { type DelegationRequest, evaluateTaskOutcome } from "./delegation-routing";
import type { Task, Workspace } from "../domain/types";
import { type DelegationContext, type TaskDelivery, requireActor, manages } from "./delegation";
import { createQueuedTask, resolveDelegationEngine } from "./delegation-task-creation";
import { startQueuedTasks } from "./delegation-queue";
import { prepareDelegationRequest, requireDelegationRoot } from "./delegation-request";

export { prepareDelegationRequest } from "./delegation-request";

export async function spawn(
  coordinator: DelegationContext,
  actorId: string,
  request: DelegationRequest,
  delivery: TaskDelivery = {},
): Promise<Task> {
  const parent = requireActor(coordinator, actorId);
  if (parent.sideQuestion) throw new Error(t("btw.readOnly"));
  if (!isKnownRoute(request)) throw new Error(t("models.routeInvalid"));
  const prepared = prepareDelegationRequest(coordinator, actorId, request, delivery);
  const repeated = repeatedTask(coordinator, prepared, delivery);
  prepared.request = placeRequest(coordinator, {
    parent, request: prepared.request, retriedTask: prepared.retriedTask, repeated, delivery,
  });
  const root = requireDelegationRoot(coordinator, parent, prepared.request);
  prepared.request.contextTaskIds = sharedContext(coordinator, actorId, root.id, {
    request: prepared.request, delivery,
  });
  if (prepared.request.contextTaskIds)
    prepared.request.requirements = { ...prepared.request.requirements, mcp: true };
  if (needsRepositoryDiscovery(root, prepared.request, delivery))
    await requireRepository(coordinator, root);
  const dependencyError = appliedDependencyError(
    coordinator.tasks,
    { rootId: root.id, requiresApplied: request.requiresApplied, sshDirectory: delivery.sshDirectory },
    (taskId) => manages(coordinator, actorId, taskId),
  );
  if (dependencyError) throw new Error(dependencyError);
  const task = createQueuedTask(coordinator, {
    parent,
    rootId: root.id,
    prepared,
    routing: resolveDelegationEngine(coordinator, parent, prepared.request),
    delivery,
  });
  task.writePaths = reserveEditScope(coordinator.tasks, {
    ...task, writePaths: request.writePaths ?? (task.editing ? repeated?.writePaths : undefined),
  });
  registerTask(coordinator, task, { parent, request, retriedTask: prepared.retriedTask });
  void startQueuedTasks(coordinator);
  return task;
}

function isKnownRoute({ task, tier }: DelegationRequest) {
  return (
    (task === undefined || taskKinds.includes(task)) &&
    (tier === undefined || tiers.includes(tier))
  );
}

function repeatedTask(
  coordinator: DelegationContext,
  prepared: ReturnType<typeof prepareDelegationRequest>,
  delivery: TaskDelivery,
): Task | undefined {
  const repeated =
    prepared.retriedTask ??
    coordinator.tasks.find((task) => task.id === delivery.escalatedFrom);
  if (repeated?.sshDirectory && !delivery.sshDirectory)
    throw new Error(t("execution.sshRepeat"));
  return repeated;
}

interface Placement {
  parent: Actor;
  request: DelegationRequest;
  retriedTask: Task | undefined;
  repeated: Task | undefined;
  delivery: TaskDelivery;
}

function placeRequest(
  coordinator: DelegationContext,
  placement: Placement,
): DelegationRequest {
  const { request, repeated } = placement;
  const mode = coordinator.executionMode?.() ?? "standard";
  const machineId = request.machineId ?? repeated?.requestedMachineId;
  if (machineId !== undefined && (!machineId || mode === "standard"))
    throw new Error(t("execution.remoteRequired"));
  const isolated =
    !!machineId || mode === "isolated" || inheritsIsolation(coordinator, placement);
  if (request.isolated && mode === "standard" && !isolated)
    throw new Error(t("core.isolationDisabled"));
  return {
    ...request,
    machineId,
    isolated: isolated || request.isolated,
    requirements: request.requirements ?? repeated?.requirements,
  };
}

function inheritsIsolation(
  coordinator: DelegationContext,
  { parent, retriedTask, delivery }: Placement,
) {
  if (parent.task?.isolated || retriedTask?.isolated) return true;
  const sourceId = delivery.review?.reviewTarget ?? delivery.escalatedFrom;
  return coordinator.tasks.find((task) => task.id === sourceId)?.isolated;
}

function sharedContext(
  coordinator: DelegationContext,
  actorId: string,
  rootId: string,
  { request, delivery }: { request: DelegationRequest; delivery: TaskDelivery },
) {
  const canShare =
    !delivery.review && request.task !== "review" && !delivery.sshDirectory && !request.isolated;
  return sharedReportIds(
    request.contextTaskIds, rootId, coordinator.tasks,
    (taskId) => canShare && manages(coordinator, actorId, taskId),
  );
}

function needsRepositoryDiscovery(
  root: Workspace["folders"][number],
  request: DelegationRequest,
  delivery: TaskDelivery,
) {
  return request.editing && !delivery.sshDirectory && !root.repository;
}

async function requireRepository(
  coordinator: DelegationContext,
  root: Workspace["folders"][number],
) {
  root.repository = await coordinator.changes.repositoryOf(root.path);
  if (!root.repository) throw new Error(t("core.editingNeedsGit"));
}

function registerTask(
  coordinator: DelegationContext,
  task: Task,
  { parent, request, retriedTask }: { parent: Actor; request: DelegationRequest; retriedTask: Task | undefined },
) {
  coordinator.saveTask(task);
  if (retriedTask) {
    const previousAttempt = coordinator.tasks.find((candidate) => candidate.id === retriedTask.id);
    if (previousAttempt) evaluateTaskOutcome(coordinator, previousAttempt);
  }
  if (parent === coordinator.attendant)
    coordinator.handoff(task.id, "running", {
      title: request.prompt.trim().split("\n")[0]!.slice(0, 200),
      target: task.id,
    });
}
