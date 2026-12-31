import { integrationBlocker } from "./delivery-eligibility";
import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import { type TaskKind, type Tier } from "../domain/models/types";
import type { Actor } from "./actor";
import { normalizeGroup, type BestOfNChoice } from "./best-of-n";
import type { ChangeIntegration } from "../ports/change-integration";
import type { CoordinatorStore } from "../ports/persistence";
import type { ChangeSet, Conversation, EngineId, Task } from "../domain/types";
import { isEngine, settledStates } from "../domain/types";
import { activeRoot } from "../domain/workspace";
import { review } from "./delivery-review-view";

export { review } from "./delivery-review-view";
export { listCheckpoints, restoreCheckpoint, reconcile, acknowledgeReconciliation } from "./workspace-recovery";

export interface WorkspaceIntegrationContext {
  requireActor: (actorId: string) => Actor;
  readonly main: Actor;
  readonly tasks: Task[];
  readonly reviewDeliveries: boolean;
  readonly integrationSignal: AbortSignal;
  readonly reviewsStarting: Set<string>;
  remotePrincipal(): boolean;
  readonly reviews: Map<string, string>;
  latestReview: (reviewTarget: string, rootId?: string) => Task;
  restoring: boolean;
  readonly conversation: Conversation;
  readonly changes: ChangeIntegration;
  readonly applying: Set<Promise<unknown>>;
  readonly choosingComparisonGroups: Set<string>;
  saveTask: (task: Task) => void;
  interruptTask: (id: string) => Promise<void>;
  cleanWorktrees: () => Promise<number>;
  readonly maxActors: number;
  readonly maxDepth: number;
  refusal: (engine: EngineId) => string | undefined;
  allowedModels: (engine: EngineId) => string[] | undefined;
  spawn: (
    actorId: string,
    input: {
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
      retryOf?: string;
      group?: string;
    },
    extra?: Pick<Task, "review" | "escalatedFrom">,
  ) => Promise<Task>;
  readonly switching: boolean;
  readonly closing: boolean;
  readonly store: CoordinatorStore;
  notify: () => void;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
  ) => void;
  unclosedCandidate: Actor | undefined;
  closePrincipalSession: (actor: Actor) => Promise<void>;
  readonly actors: Map<string, Actor>;
  notice: string;
}

export async function apply(
  coordinator: WorkspaceIntegrationContext,
  actorId: string,
  taskId: string,
  revision: string,
): Promise<ChangeSet> {
  if (coordinator.restoring) throw new Error(t("core.processRunning"));
  const actor = coordinator.requireActor(actorId);
  if (actor !== coordinator.main) throw new Error(t("core.applyOnlyPrincipal"));
  if (coordinator.conversation.mode === "plan")
    throw new Error(t("core.applyNotInPlan"));
  const task = coordinator.tasks.find((candidate) => candidate.id === taskId);
  if (isComparisonChoiceUnavailable(coordinator, task))
    throw new Error(t("core.changeDiscarded"));
  if (!task?.changeSet || !isReviewedRevision(coordinator, task, revision))
    throw new Error(t("core.reviewBeforeApply"));
  const { group } = task;
  if (group) coordinator.choosingComparisonGroups.add(group);
  try {
    return await incorporateReviewedChange(coordinator, task, task.changeSet, revision);
  } finally {
    if (group) coordinator.choosingComparisonGroups.delete(group);
  }
}

const isReviewedRevision = (coordinator: WorkspaceIntegrationContext, task: Task, revision: string) =>
  coordinator.reviews.get(task.id) === revision && task.changeSet?.resultCommit === revision;

function isComparisonChoiceUnavailable(coordinator: WorkspaceIntegrationContext, task?: Task): boolean {
  if (task?.discarded || task?.changeSet?.status === "discarded") return true;
  const group = task?.group;
  return !!group &&
    (coordinator.choosingComparisonGroups.has(group) || isGroupDecided(coordinator, task));
}

function isGroupDecided(coordinator: WorkspaceIntegrationContext, task: Task) {
  return coordinator.tasks.some((other) =>
    other.group === task.group && other.id !== task.id && other.changeSet?.status === "applied");
}

async function incorporateReviewedChange(
  coordinator: WorkspaceIntegrationContext,
  task: Task,
  changeSet: ChangeSet,
  revision: string,
): Promise<ChangeSet> {
  function verifyEligibility() {
    coordinator.integrationSignal.throwIfAborted();
    if (coordinator.conversation.mode === "plan") throw new Error(t("core.applyNotInPlan"));
    if (coordinator.reviewsStarting.has(`${task.rootId}:${task.id}`)) throw new Error(t("review.running"));
    if (!isReviewedRevision(coordinator, task, revision))
      throw new Error(t("core.reviewBeforeApply"));
    const blocker = integrationBlocker(task, coordinator.latestReview(task.id), coordinator.reviewDeliveries);
    if (blocker) throw new Error(blocker);
  }
  verifyEligibility();
  const started = performance.now();
  const applyChanges = coordinator.changes.apply(changeSet, revision, `${task.id}:${revision}`, {
    verifyEligibility,
    signal: coordinator.integrationSignal,
    remotePrincipal: coordinator.remotePrincipal(),
  });
  coordinator.applying.add(applyChanges);
  try {
    const integrated = await applyChanges;
    if (changeSet.status !== "applied") {
      integrated.integrationMs = (changeSet.integrationMs ?? 0) + Math.round(performance.now() - started);
      if (integrated.status !== "applied")
        integrated.integrationFailures = (changeSet.integrationFailures ?? 0) + 1;
    }
    task.changeSet = integrated;
  } finally {
    coordinator.applying.delete(applyChanges);
  }
  coordinator.saveTask(task);
  if (task.changeSet.status === "applied" && task.group)
    await discardComparisonAlternatives(coordinator, task);
  void coordinator.cleanWorktrees().catch(() => {});
  return task.changeSet;
}

async function discardComparisonAlternatives(
  coordinator: WorkspaceIntegrationContext,
  winner: Task,
): Promise<void> {
  for (const alternative of coordinator.tasks.filter(
    (task) => task.group === winner.group && task.id !== winner.id,
  )) {
    if (!settledStates.includes(alternative.state))
      await coordinator.interruptTask(alternative.id);
    const latestAlternative = coordinator.tasks.find((task) => task.id === alternative.id);
    if (!latestAlternative) continue;
    latestAlternative.discarded = true;
    if (latestAlternative.changeSet && latestAlternative.changeSet.status !== "applied")
      latestAlternative.changeSet = { ...latestAlternative.changeSet, status: "discarded" };
    coordinator.saveTask(latestAlternative);
  }
}

export async function compare(
  coordinator: WorkspaceIntegrationContext,
  choices: readonly BestOfNChoice[],
  prompt: string,
  group = randomUUID(),
): Promise<{ group: string; tasks: Task[] }> {
  const cleanGroup = normalizeGroup(group) ?? randomUUID();
  if (!Array.isArray(choices) || choices.length < 2)
    throw new Error(t("cmd.bestOfNUsage"));
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt) throw new Error(t("core.describeTask"));
  if (coordinator.maxActors < 2) throw new Error(t("core.delegationNeedsAgents"));
  if (coordinator.main.depth >= coordinator.maxDepth)
    throw new Error(t("core.depthLimit", { max: coordinator.maxDepth }));
  if (coordinator.conversation.mode === "plan")
    throw new Error(t("core.planAnalysisOnly"));
  const root = activeRoot(coordinator.conversation.workspace);
  if (!root.repository)
    root.repository = await coordinator.changes.repositoryOf(root.path);
  if (!root.repository) throw new Error(t("core.editingNeedsGit"));
  for (const choice of choices) validateComparisonChoice(coordinator, choice);
  const tasks: Task[] = [];
  for (const choice of choices)
    tasks.push(
      await coordinator.spawn(coordinator.main.id, {
        engine: choice.engine,
        model: choice.model,
        effort: choice.effort,
        prompt: cleanPrompt,
        editing: true,
        fresh: true,
        group: cleanGroup,
      }),
    );
  return { group: cleanGroup, tasks };
}

function validateComparisonChoice(
  coordinator: WorkspaceIntegrationContext,
  choice: BestOfNChoice,
): void {
  if (!isEngine(choice.engine)) throw new Error(t("cmd.chooseEngine"));
  const refusal = coordinator.refusal(choice.engine);
  if (refusal) throw new Error(refusal);
  const allowedModels = coordinator.allowedModels(choice.engine);
  if (choice.model && allowedModels && !allowedModels.includes(choice.model))
    throw new Error(
      t("core.modelUnavailable", {
        model: choice.model,
        models: allowedModels.join(", "),
      }),
    );
}

export async function choose(
  coordinator: WorkspaceIntegrationContext,
  taskId: string,
): Promise<ChangeSet> {
  const reviewed = review(coordinator, coordinator.main.id, taskId);
  return apply(coordinator, coordinator.main.id, taskId, reviewed.revision);
}
