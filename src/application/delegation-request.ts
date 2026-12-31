import { t } from "../i18n/core";
import { type TaskKind } from "../domain/models/types";
import type { Actor } from "./actor";
import { normalizeAgentName } from "../domain/agent-identity";
import { normalizeGroup } from "./best-of-n";
import { type DelegationRequest } from "./delegation-routing";
import type { Task, Workspace } from "../domain/types";
import { type DelegationContext, type TaskDelivery, manages } from "./delegation";

const strongTasks: TaskKind[] = ["debug", "architecture", "image"];

export function prepareDelegationRequest(
  coordinator: DelegationContext,
  actorId: string,
  request: DelegationRequest,
  delivery: TaskDelivery,
) {
  requireManagedDependencies(coordinator, actorId, request.dependsOn);
  if (request.priority && !["normal", "low", "high"].includes(request.priority))
    throw new Error(t("models.routeInvalid"));
  const reason = request.reason?.trim() || undefined;
  const shouldUseDefaultTier = isUnjustifiedStrongTier(request, reason, delivery);
  if (shouldUseDefaultTier) request = { ...request, tier: undefined };
  const retriedTask = requireRetriedTask(coordinator, actorId, request.retryOf);
  const name = normalizeAgentName(request.name);
  if (request.name !== undefined && !name)
    throw new Error(t("core.agentNameInvalid"));
  const group = normalizeGroup(request.group);
  return { request, reason, shouldUseDefaultTier, retriedTask, name, group };
}

function requireManagedDependencies(
  coordinator: DelegationContext,
  actorId: string,
  dependsOn: string[] | undefined,
) {
  if (!dependsOn) return;
  const isUnmanaged = (id: string) =>
    !coordinator.tasks.some((task) => task.id === id) ||
    !manages(coordinator, actorId, id);
  if (!Array.isArray(dependsOn) || dependsOn.length > 32 || dependsOn.some(isUnmanaged))
    throw new Error(t("core.taskNotFound"));
}

function isUnjustifiedStrongTier(
  request: DelegationRequest,
  reason: string | undefined,
  delivery: TaskDelivery,
) {
  if (request.tier !== "strong" || !request.task || strongTasks.includes(request.task)) return false;
  return !reason && !request.retryOf && !delivery.escalatedFrom;
}

function requireRetriedTask(
  coordinator: DelegationContext,
  actorId: string,
  retryOf: string | undefined,
): Task | undefined {
  if (!retryOf) return;
  const retriedTask = coordinator.tasks.find((task) => task.id === retryOf);
  if (!retriedTask || !manages(coordinator, actorId, retriedTask.id))
    throw new Error(t("core.retryNotFound"));
  if (retriedTask.state === "unknown" && retriedTask.recoveryId)
    throw new Error(t("execution.lostReply"));
  return retriedTask;
}

const isValidTimeout = (timeoutMs: number | undefined) =>
  timeoutMs === undefined || (Number.isInteger(timeoutMs) && timeoutMs >= 1000);

function isReadOnlyRequester(coordinator: DelegationContext, parent: Actor) {
  return (
    coordinator.conversation.mode === "plan" ||
    parent === coordinator.attendant ||
    (!!parent.task && !parent.task.editing)
  );
}

export function requireDelegationRoot(
  coordinator: DelegationContext,
  parent: Actor,
  request: DelegationRequest,
): Workspace["folders"][number] {
  if (coordinator.maxActors < 2)
    throw new Error(t("core.delegationNeedsAgents"));
  if (parent.depth >= coordinator.maxDepth)
    throw new Error(t("core.depthLimit", { max: coordinator.maxDepth }));
  if (!request.prompt.trim()) throw new Error(t("core.describeTask"));
  if (!isValidTimeout(request.timeoutMs))
    throw new Error(t("core.timeoutInvalid"));
  const rootId =
    request.rootId ||
    parent.task?.rootId ||
    coordinator.conversation.workspace.activeRootId;
  const root = coordinator.conversation.workspace.folders.find(
    (folder) => folder.id === rootId || folder.name === rootId,
  );
  if (!root?.available) throw new Error(t("core.targetUnavailable"));
  if (request.editing && isReadOnlyRequester(coordinator, parent))
    throw new Error(t("core.planAnalysisOnly"));
  return root;
}
