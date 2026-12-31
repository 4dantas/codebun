import type { TaskRequirements } from "../domain/execution-settings";
import {
  classifyOutcome,
  outcomeStats as summarizeOutcomes,
  type DeliverySample,
  type StoredDelivery,
} from "../domain/models/outcomes";
import { usageCost } from "../domain/models/public-facts";
import { listPrice } from "./model-profiles";
import { selectRoute } from "../domain/models/select";
import { taskKinds, type TaskKind, type Tier } from "../domain/models/types";
import type { DelegationContext } from "./delegation";
import {
  terminalStates,
  type EngineId,
  type Task,
  type TaskOutcome,
} from "../domain/types";

export interface DelegationRequest {
  isolated?: boolean;
  machineId?: string;
  requirements?: TaskRequirements;
  name?: string;
  engine?: EngineId;
  prompt: string;
  rootId?: string;
  editing?: boolean;
  fresh?: boolean;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  task?: TaskKind;
  tier?: Tier;
  reason?: string;
  avoid?: EngineId[];
  avoidFamilies?: string[];
  dependsOn?: string[];
  requiresApplied?: string[];
  writePaths?: string[];
  contextTaskIds?: string[];
  priority?: Task["priority"];
  retryOf?: string;
  group?: string;
}

export function selectTaskRoute(
  coordinator: DelegationContext,
  input: {
    task: TaskKind;
    isolated?: boolean;
    machineId?: string;
    tier?: Tier;
    effort?: string;
    engine?: EngineId;
    avoid?: EngineId[];
    avoidFamilies?: string[];
  },
  fallback: EngineId,
): ReturnType<typeof selectRoute> {
  return selectRoute(
    {
      task: input.task,
      tier: input.tier,
      effort: input.effort,
      avoid: input.avoid,
      avoidFamilies: input.avoidFamilies,
      learning: coordinator.routingLearning,
      stats:
        coordinator.routingLearning === "off"
          ? undefined
          : outcomeStats(coordinator, input.task),
    },
    coordinator
      .routeCandidates(fallback)
      .filter(
        (candidate) =>
          (!input.engine || candidate.engine === input.engine) &&
          (!input.isolated ||
            coordinator.supportsRemote?.(candidate.engine, input.machineId) !== false),
      ),
  );
}

export function outcomeSummary(coordinator: DelegationContext): string {
  if (coordinator.routingLearning === "off") return "";
  const cells = taskKinds.flatMap((kind) =>
    Object.entries(outcomeStats(coordinator, kind))
      .map(([key, { success, failure, costUsd, priced }]) => ({
        kind,
        key,
        success,
        sampleCount: success + failure,
        averageCost: costUsd && priced ? ` $${(costUsd / priced).toFixed(2)}` : "",
      }))
      .filter((cell) => cell.sampleCount >= 5)
      .sort((left, right) => right.sampleCount - left.sampleCount)
      .slice(0, 3),
  );
  return cells.length
    ? `Delivery outcomes in every session (accepted/total and average list cost per attempt; work accepted with open findings counts half, harder work often goes to stronger models): ${cells.map((cell) => `${cell.kind} ${cell.key} ${cell.success}/${cell.sampleCount}${cell.averageCost}`).join("; ")}.`
    : "";
}

function outcomeStats(
  coordinator: DelegationContext,
  kind: TaskKind,
): ReturnType<typeof summarizeOutcomes> {
  const now = Date.now();
  if (!coordinator.verified || now - coordinator.verified.at > 60_000) {
    const samples = coordinator.store
      .settledDeliveries()
      .map((delivery) => withListCost(coordinator, delivery));
    coordinator.verified = {
      at: now,
      byKind: new Map(
        taskKinds.map((kind) => [kind, summarizeOutcomes(samples, kind)]),
      ),
    };
  }
  return coordinator.verified.byKind.get(kind) ?? {};
}

function withListCost(
  coordinator: DelegationContext,
  { usageByModel, ...delivery }: StoredDelivery,
): DeliverySample {
  const usages = Object.entries(usageByModel ?? {});
  if (!usages.length) return delivery;
  let costUsd = 0;
  for (const [model, usage] of usages) {
    const pricedModel = model || delivery.model;
    const price = pricedModel && listPrice(coordinator.store, pricedModel);
    if (!price) return delivery;
    costUsd += usageCost(usage, price);
  }
  return { ...delivery, costUsd };
}

function isSameOutcome(outcome: TaskOutcome, previous: TaskOutcome | undefined) {
  if (!previous || outcome.verdict !== previous.verdict || outcome.reason !== previous.reason)
    return false;
  const comparedFields = (compared: TaskOutcome) =>
    JSON.stringify([compared.revision ?? null, compared.hasDecidedFindings ?? null, compared.taint, compared.checks]);
  return comparedFields(outcome) === comparedFields(previous);
}

export function evaluateTaskOutcome(
  coordinator: DelegationContext,
  task: Task,
  save = true,
): TaskOutcome | undefined {
  if (!terminalStates.includes(task.state)) return task.outcome;
  const review = coordinator.tasks
    .filter(
      (candidate) =>
        candidate.review?.reviewTarget === task.id &&
        candidate.state === "completed",
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const tools = coordinator.store.toolEvents(task.conversationId, task.id);
  const outcome = classifyOutcome({
    task,
    tools,
    findings: review?.review?.findings,
    retried: coordinator.tasks.some((retry) => retry.retryOf === task.id),
    now: new Date().toISOString(),
  });
  if (isSameOutcome(outcome, task.outcome)) return task.outcome;
  task.outcome = outcome;
  coordinator.verified = undefined;
  if (save) coordinator.saveTask(task);
  return outcome;
}

export function reevaluateReviewedTasks(coordinator: DelegationContext) {
  const reviewTargets = new Set(
    coordinator.tasks
      .filter((reviewer) => reviewer.state === "completed")
      .map((reviewer) => reviewer.review?.reviewTarget),
  );
  for (const task of coordinator.tasks)
    if (reviewTargets.has(task.id)) evaluateTaskOutcome(coordinator, task);
}

export function hasReplacementTask(
  coordinator: DelegationContext,
  task: Task,
): boolean {
  return (
    !!task.escalatedTo ||
    coordinator.tasks.some((retry) => retry.retryOf === task.id)
  );
}
