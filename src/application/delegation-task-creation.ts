import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { agentName } from "../domain/agent-identity";
import { type DelegationRequest, selectTaskRoute } from "./delegation-routing";
import type { EngineId, Task } from "../domain/types";
import { type DelegationContext, type TaskDelivery } from "./delegation";
import { prepareDelegationRequest } from "./delegation-spawn";

function chooseEngine(
  coordinator: DelegationContext,
  parent: Actor,
  request: DelegationRequest,
) {
  const delegationDefault = coordinator.delegationDefault();
  const availableEngines = coordinator
    .availableEngines()
    .filter(
      (engine) =>
        !request.isolated || coordinator.supportsRemote?.(engine, request.machineId) !== false,
    );
  const fallback =
    delegationDefault === "auto" ? parent.engine : delegationDefault;
  const route =
    request.task && !request.model
      ? selectTaskRoute(
          coordinator,
          { ...request, task: request.task },
          fallback,
        )
      : undefined;
  const engine =
    request.engine ||
    route?.engine ||
    preferredEngine(fallback, availableEngines, request.avoid);
  if (request.machineId && !availableEngines.includes(engine))
    throw new Error(t("execution.remoteRequired"));
  return { engine, route };
}

function preferredEngine(
  fallback: EngineId,
  availableEngines: EngineId[],
  avoid: EngineId[] | undefined,
): EngineId {
  const eligibleEngines = availableEngines.filter((engine) => !avoid?.includes(engine));
  if (eligibleEngines.includes(fallback)) return fallback;
  if (eligibleEngines[0]) return eligibleEngines[0];
  return availableEngines.includes(fallback) ? fallback : (availableEngines[0] ?? fallback);
}

export function resolveDelegationEngine(
  coordinator: DelegationContext,
  parent: Actor,
  request: DelegationRequest,
) {
  const { engine, route } = chooseEngine(coordinator, parent, request);
  const refusal = coordinator.refusal(engine);
  if (refusal) throw new Error(refusal);
  const usesRequestedModel = engine === (request.engine || parent.engine);
  return {
    engine,
    route,
    requestedModelSettings: usesRequestedModel
      ? { model: requireAllowedModel(coordinator, engine, request.model), effort: request.effort }
      : {},
  };
}

function requireAllowedModel(
  coordinator: DelegationContext,
  engine: EngineId,
  requested: string | undefined,
): string | undefined {
  if (!requested) return requested;
  const allowedModels = coordinator.allowedModels(engine);
  const model = coordinator.familyModel(engine, requested);
  if (model && allowedModels && !allowedModels.includes(model))
    throw new Error(
      t("core.modelUnavailable", { model, models: allowedModels.join(", ") }),
    );
  return model;
}

interface QueuedTaskBlueprint {
  parent: Actor;
  rootId: string;
  prepared: ReturnType<typeof prepareDelegationRequest>;
  routing: ReturnType<typeof resolveDelegationEngine>;
  delivery: TaskDelivery;
}

export function createQueuedTask(
  coordinator: DelegationContext,
  { parent, rootId, prepared, routing, delivery }: QueuedTaskBlueprint,
): Task {
  const { request, retriedTask, name, group } = prepared;
  const { engine, requestedModelSettings } = routing;
  const id = randomUUID();
  const createdAt = new Date(
    (coordinator.lastTaskAt = Math.max(Date.now(), coordinator.lastTaskAt + 1)),
  ).toISOString();
  return {
    id,
    name: agentName({ id, name }),
    ...requestedPlacement(request),
    ...requestedRelations(request),
    conversationId: coordinator.conversation.id,
    parentId: parent.id,
    engine,
    ...requestedModelSettings,
    ...routeFields(prepared, routing),
    ...(retriedTask ? { retryOf: retriedTask.id } : {}),
    ...(request.task ? { task: request.task, tier: request.tier } : {}),
    ...(group ? { group } : {}),
    timeoutMs: request.timeoutMs,
    ...delivery,
    rootId,
    prompt:
      request.fresh === false
        ? coordinator.context(parent) + "\n\n" + request.prompt
        : request.prompt,
    depth: parent.depth + 1,
    state: "queued",
    editing: !!request.editing,
    generation: coordinator.conversation.generation,
    createdAt,
    updatedAt: createdAt,
  };
}

function requestedPlacement({ isolated, machineId, requirements }: DelegationRequest) {
  return {
    ...(isolated && { isolated: true }),
    ...(machineId && { requestedMachineId: machineId, executionTarget: machineId }),
    ...(requirements && { requirements }),
  };
}

function requestedRelations({ contextTaskIds, dependsOn, requiresApplied, priority }: DelegationRequest) {
  return {
    ...(contextTaskIds && { contextTaskIds }),
    ...(dependsOn?.length && { dependsOn: [...new Set(dependsOn)] }),
    ...(requiresApplied?.length && { requiresApplied: [...new Set(requiresApplied)] }),
    ...(priority && { priority }),
  };
}

function routeFields(
  { request, reason, shouldUseDefaultTier }: QueuedTaskBlueprint["prepared"],
  { route }: QueuedTaskBlueprint["routing"],
) {
  const tierReason = reason && request.tier === "strong" ? { tierReason: reason } : {};
  if (!route) return tierReason;
  const isRestricted = request.engine || request.avoid?.length || request.avoidFamilies?.length;
  const { engine, avoid, avoidFamilies } = request;
  return {
    model: route.model,
    effort: route.effort,
    routeReason: shouldUseDefaultTier
      ? `strong override omitted without reason; ${route.reason}`
      : route.reason,
    routeTier: route.tier,
    shadowRoute: route.shadow,
    ...tierReason,
    ...(isRestricted ? { routeInput: { engine, avoid, avoidFamilies } } : {}),
  };
}
