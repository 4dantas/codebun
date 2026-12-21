import { integrationBlocker } from "./delivery-eligibility";
import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import { type TaskKind, type Tier } from "../domain/models/types";
import type { Actor } from "./actor";
import { normalizeGroup, type BestOfNChoice } from "./best-of-n";
import type {
  ChangeIntegration,
  Checkpoint,
  CheckpointRestore,
} from "../ports/change-integration";
import type { CoordinatorStore } from "../ports/persistence";
import { openFindings, type Finding } from "../domain/review-findings";
import type {
  ChangeSet,
  Conversation,
  EngineId,
  Message,
  RootFolder,
  Task,
} from "../domain/types";
import { errorMessage, isEngine, settledStates, terminalStates } from "../domain/types";
import { activeRoot } from "../domain/workspace";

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
    sender?: Message["sender"],
  ) => void;
  unclosedCandidate: Actor | undefined;
  closePrincipalSession: (actor: Actor) => Promise<void>;
  readonly actors: Map<string, Actor>;
  notice: string;
}

type ReviewFinding = Omit<Finding, "line"> & { line: number | undefined };
type ReviewProgress =
  | { reviewing?: undefined; findings?: undefined }
  | { reviewing: boolean; findings: ReviewFinding[] };

type DeliveryReview = {
  outcome?: Task["outcome"];
  integrationError?: string;
  evidence?: string[];
  history?: Task["history"];
  task: string;
  revision: string;
  result: string | undefined;
  diff: string | undefined;
  repository: string;
  worktreeFinishLog?: string;
  didWorktreeFinishFail?: boolean;
  status: ChangeSet["status"];
} & ReviewProgress;

export function review(
  coordinator: WorkspaceIntegrationContext,
  actorId: string,
  taskId: string,
): DeliveryReview {
  const actor = coordinator.requireActor(actorId);
  if (actor !== coordinator.main) throw new Error(t("core.reviewOnlyPrincipal"));
  const task = coordinator.tasks.find((candidate) => candidate.id === taskId);
  if (task?.awaitingAuthentication) throw new Error(t("core.taskAwaitsLogin"));
  if (!task?.changeSet?.resultCommit)
    throw new Error(t("core.diffUnavailable"));
  coordinator.reviews.set(task.id, task.changeSet.resultCommit);
  return {
    task: task.id,
    revision: task.changeSet.resultCommit,
    outcome: task.outcome,
    integrationError: task.changeSet.error,
    history: task.history,
    evidence: task.changeSet.evidence,
    result: task.result,
    diff: task.changeSet.patch,
    repository: task.changeSet.repository,
    status: task.changeSet.status,
    worktreeFinishLog: task.changeSet.worktreeFinishLog,
    didWorktreeFinishFail: task.changeSet.didWorktreeFinishFail,
    ...reviewOf(coordinator, task.id),
  };
}

function reviewOf(
  coordinator: WorkspaceIntegrationContext,
  taskId: string,
): ReviewProgress {
  const review = coordinator.latestReview(taskId);
  if (!review?.review) return {};
  return {
    reviewing: !terminalStates.includes(review.state),
    findings: openFindings(review.review.findings).map(
      ({ id, severity, file, line, title, explanation, state }) => ({
        id,
        severity,
        file,
        line,
        title,
        explanation,
        state,
      }),
    ),
  };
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
  if (
    !task?.changeSet ||
    coordinator.reviews.get(taskId) !== revision ||
    task.changeSet.resultCommit !== revision
  )
    throw new Error(t("core.reviewBeforeApply"));
  const { group } = task;
  if (group) coordinator.choosingComparisonGroups.add(group);
  try {
    return await incorporateReviewedChange(coordinator, task, task.changeSet, revision);
  } finally {
    if (group) coordinator.choosingComparisonGroups.delete(group);
  }
}

function isComparisonChoiceUnavailable(coordinator: WorkspaceIntegrationContext, task?: Task): boolean {
  if (task?.discarded || task?.changeSet?.status === "discarded") return true;
  const group = task?.group;
  return !!group && (
    coordinator.choosingComparisonGroups.has(group) ||
    coordinator.tasks.some((other) =>
      other.group === group && other.id !== task.id && other.changeSet?.status === "applied")
  );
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
    if (coordinator.reviews.get(task.id) !== revision || task.changeSet?.resultCommit !== revision)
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

function checkpointRoot(
  coordinator: WorkspaceIntegrationContext,
  rootId: string,
): RootFolder {
  const root = coordinator.conversation.workspace.folders.find(
    (root) => root.id === rootId,
  );
  if (!root?.available) throw new Error(t("core.folderUnavailable"));
  return root;
}

export async function listCheckpoints(
  coordinator: WorkspaceIntegrationContext,
  rootId = coordinator.conversation.workspace.activeRootId,
): Promise<Checkpoint[]> {
  const root = checkpointRoot(coordinator, rootId);
  return root.repository
    ? coordinator.changes.listCheckpoints(root.repository, coordinator.conversation.id)
    : [];
}

export async function restoreCheckpoint(
  coordinator: WorkspaceIntegrationContext,
  ref: string,
  rootId = coordinator.conversation.workspace.activeRootId,
): Promise<CheckpointRestore> {
  if (
    coordinator.restoring ||
    coordinator.main.busy ||
    coordinator.switching ||
    coordinator.closing ||
    coordinator.applying.size
  )
    throw new Error(t("core.processRunning"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeRun"));
  if (coordinator.conversation.mode === "plan")
    throw new Error(t("changes.restoreNotInPlan"));
  const root = checkpointRoot(coordinator, rootId);
  if (!root.repository) throw new Error(t("changes.checkpointNeedsGit"));
  coordinator.restoring = true;
  const principalOperation = `principal:${coordinator.conversation.id}`;
  coordinator.store.saveOperation(principalOperation, {
    status: "running",
    checkpoint: ref,
  });
  const restore = coordinator.changes.restoreCheckpoint(
    root.repository,
    coordinator.conversation.id,
    ref,
    `restore:${randomUUID()}`,
  );
  coordinator.applying.add(restore);
  try {
    const restoration = await restore;
    if (restoration.status === "unknown") coordinator.main.state = "unknown";
    else coordinator.store.saveOperation(principalOperation, { status: "settled" });
    return restoration;
  } catch (error) {
    coordinator.store.saveOperation(principalOperation, {
      status: "settled-error",
      message: errorMessage(error),
    });
    throw error;
  } finally {
    coordinator.restoring = false;
    coordinator.applying.delete(restore);
    coordinator.notify();
  }
}

export async function reconcile(
  coordinator: WorkspaceIntegrationContext,
): Promise<string | undefined> {
  const lines: string[] = [];
  for (const root of coordinator.conversation.workspace.folders.filter(
    (root) => root.repository,
  )) {
    const status = await coordinator.changes.status(root.repository!).catch(() => "");
    lines.push(`${root.name}:\n${status}`);
  }
  const repositoryLineCount = lines.length;
  for (const task of coordinator.tasks.filter((task) => task.state === "unknown"))
    lines.push(
      t("core.reconcileTask", {
        id: task.id,
        worktree: task.changeSet?.worktree || t("core.noWorktree"),
        short: task.id.slice(0, 8),
      }),
    );
  const changeIds = new Set(
    coordinator.tasks.map((task) => task.changeSet?.id).filter(Boolean),
  );
  for (const operation of coordinator.store
    .operations()
    .filter(
      (operation) =>
        (changeIds.has(operation.changeId) ||
          operation.conversationId === coordinator.conversation.id) &&
        operation.status !== "applied",
    ))
    lines.push(
      t("core.reconcileOperation", {
        id: operation.changeId || operation.checkpoint,
        status: operation.status,
        count: (operation.applied || []).length,
        files: (operation.before || []).map((file: { path: string }) => file.path).join(", "),
      }),
    );
  if (coordinator.main.state !== "unknown" && lines.length === repositoryLineCount) return;
  const report = lines.join("\n");
  coordinator.log(coordinator.main, report || t("core.noGitChanges"));
  return report;
}

export async function acknowledgeReconciliation(
  coordinator: WorkspaceIntegrationContext,
): Promise<void> {
  if (coordinator.main.busy) throw new Error(t("core.processRunning"));
  if (coordinator.unclosedCandidate) {
    await coordinator.closePrincipalSession(coordinator.unclosedCandidate);
    coordinator.actors.delete(coordinator.unclosedCandidate.id);
    coordinator.unclosedCandidate = undefined;
  }
  await coordinator.closePrincipalSession(coordinator.main);
  coordinator.main.state = "idle";
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
    status: "reconciled-by-user",
  });
  coordinator.notice = t("core.reconciled");
  coordinator.notify();
}
