import { reserveEditScope } from "./edit-scope";
import { appliedDependencyError, dependencyStatus } from "./task-dependencies";
import { orderedQueue } from "./delegation-capacity";
import { queueTaskReport, reportPreview, sharedReportContext, sharedReportIds } from "./task-reports";
import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import { exhaustedLimit, limitReachedNotice } from "./goal-verification";
import {
  nextTier,
  outcomeStats as summarizeOutcomes,
} from "../domain/models/outcomes";
import { tierRank, type RouteCandidate } from "../domain/models/select";
import {
  taskKinds,
  tiers,
  type TaskKind,
} from "../domain/models/types";
import type { Actor } from "./actor";
import {
  agentLabel,
  agentName,
  normalizeAgentName,
} from "../domain/agent-identity";
import { authenticationError } from "./authentication";
import type { LoginConnection, LoginRequest } from "../domain/authentication";
import { normalizeGroup } from "./best-of-n";
import type { ChangeIntegration } from "../ports/change-integration";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { ReadReviewGuide } from "../ports/review-guide";
import {
  type DelegationRequest,
  evaluateTaskOutcome,
  hasReplacementTask,
  selectTaskRoute,
} from "./delegation-routing";
import type { CoordinatorStore } from "../ports/persistence";
import {
  decideIndependentReviewFinding,
  requestIndependentReview,
  recordReviewResult,
  type ReviewTarget,
} from "./delegation-review";
import type { SessionSettings } from "./session-opening";
import type {
  Conversation,
  Delegation,
  EngineId,
  Message,
  Mode,
  QueuedMessage,
  SessionOptions,
  Task,
  TaskOutcome,
  ToolStep,
  TurnResult,
  Workspace,
} from "../domain/types";
import {
  errorMessage,
  OutcomeUnknownError,
  terminalStates,
} from "../domain/types";

export { latestReview } from "./delegation-review";
export { outcomeSummary, reevaluateReviewedTasks } from "./delegation-routing";

const strongTasks: TaskKind[] = ["debug", "architecture", "image"];

export type TaskDelivery = Pick<
  Task,
  "review" | "escalatedFrom" | "executionTarget" | "sshDirectory"
>;

export interface DelegationContext {
  canStartTask?: (task: Task) => boolean;
  supportsRemote?: (engine: EngineId, machineId?: string) => boolean;
  delegateTarget?: (task: Task) => string | undefined;
  executionMode?: () => "standard" | "isolated" | "auto";
  readonly engineProfile: EngineProfileLookup;
  readonly readReviewGuide: ReadReviewGuide;
  readonly actors: Map<string, Actor>;
  readonly main: Actor;
  readonly attendant: Actor | undefined;
  closing: boolean;
  readonly tasks: Task[];
  readonly maxActors: number;
  readonly maxDepth: number;
  readonly conversation: Conversation;
  readonly changes: ChangeIntegration;
  delegationDefault: () => Delegation;
  availableEngines: () => EngineId[];
  refusal: (engine: EngineId) => string | undefined;
  allowedModels: (engine: EngineId) => string[] | undefined;
  familyModel: (engine: EngineId, model: string) => string;
  lastTaskAt: number;
  context: (
    actor: Actor,
    after?: number,
    exclude?: number,
    compact?: boolean,
  ) => string;
  saveTask: (task: Task) => void;
  handoff: (
    id: string,
    state: string,
    start?: Pick<ToolStep, "title" | "target">,
  ) => boolean;
  pumping: boolean;
  open: (
    actor: Actor,
    mode: Mode,
    model?: string,
    rootId?: string,
    settings?: SessionSettings,
  ) => Promise<SessionOptions>;
  resetTurn: (actor: Actor) => void;
  runActorTurn: (actor: Actor, prompt: string) => Promise<TurnResult>;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
    sender?: Message["sender"],
  ) => void;
  readonly flush: () => Promise<void>;
  settleAsk: (
    id: string,
    state: string,
    outcome?: string,
    who?: string,
  ) => void;
  readonly store: CoordinatorStore;
  requestLogin: (engine: EngineId, connection?: LoginConnection) => void;
  readonly activity: Map<string, ToolStep & { at: number }>;
  endNativeAgents: (actor: Actor, all?: boolean) => void;
  readonly reviewDeliveries: boolean;
  notice: string;
  notify: () => void;
  readonly reviewsStarting: Set<string>;
  identity: (actor: Actor) => NonNullable<Message["sender"]>;
  submitMessage: (
    text: string,
    editable?: Pick<QueuedMessage, "draft" | "attachments" | "questionId">,
  ) => Promise<boolean>;
  readonly handoffs: Map<string, { row: number; step: ToolStep }>;
  readonly callTaskNotices: Map<string, string>;
  tellCall: (text: string) => void;
  closeSegment: (actor: Actor) => void;
  taskIdentity: (task: Task) => NonNullable<Message["sender"]>;
  readonly loginRequests: LoginRequest[];
  dismissLogin: (engine: EngineId) => void;
  denyPending: (actor: Actor) => void;
  off: (event: "change", listener: () => void) => void;
  once: (event: "change", listener: () => void) => void;
  inboxMessage: (
    sender: NonNullable<Message["sender"]>,
    text: string,
  ) => string;
  readonly routingLearning: "off" | "shadow" | "on";
  routeCandidates: (preferred: EngineId) => RouteCandidate[];
  verified:
    | {
        at: number;
        byKind: Map<TaskKind, ReturnType<typeof summarizeOutcomes>>;
      }
    | undefined;
  autoEscalate: boolean;
}

export function requireActor(
  coordinator: DelegationContext,
  actorId: string,
): Actor {
  const actor = coordinator.actors.get(actorId);
  if (!actor)
    throw new Error(
      actorId.startsWith("principal:")
        ? t("core.principalNoAuthority")
        : t("core.unknownAgent"),
    );
  if (
    actor.depth === 0 &&
    actor !== coordinator.main &&
    actor !== coordinator.attendant
  )
    throw new Error(t("core.principalNoAuthority"));
  if (actor === coordinator.attendant && actor.state === "cancelling")
    throw new Error(t("call.ended"));
  if (
    actor.task &&
    (actor.task.state === "cancelling" ||
      terminalStates.includes(actor.task.state))
  )
    throw new Error(t("core.taskEnded"));
  if (coordinator.closing) throw new Error(t("core.closing"));
  return actor;
}

export async function spawn(
  coordinator: DelegationContext,
  actorId: string,
  request: DelegationRequest,
  delivery: TaskDelivery = {},
): Promise<Task> {
  const parent = requireActor(coordinator, actorId);
  if (parent.sideQuestion) throw new Error(t("btw.readOnly"));
  if (
    (request.task !== undefined && !taskKinds.includes(request.task)) ||
    (request.tier !== undefined && !tiers.includes(request.tier))
  )
    throw new Error(t("models.routeInvalid"));
  const prepared = prepareDelegationRequest(
    coordinator,
    actorId,
    request,
    delivery,
  );
  const repeated =
    prepared.retriedTask ??
    coordinator.tasks.find((task) => task.id === delivery.escalatedFrom);
  if (repeated?.sshDirectory && !delivery.sshDirectory)
    throw new Error(t("execution.sshRepeat"));
  const mode = coordinator.executionMode?.() ?? "standard";
  const machineId = request.machineId ?? repeated?.requestedMachineId;
  if (machineId !== undefined && (!machineId || mode === "standard"))
    throw new Error(t("execution.remoteRequired"));
  const isolated =
    !!machineId ||
    mode === "isolated" ||
    parent.task?.isolated ||
    prepared.retriedTask?.isolated ||
    coordinator.tasks.find(
      (task) =>
        task.id === (delivery.review?.reviewTarget ?? delivery.escalatedFrom),
    )?.isolated;
  if (request.isolated && mode === "standard" && !isolated)
    throw new Error(t("core.isolationDisabled"));
  prepared.request = {
    ...prepared.request,
    machineId,
    isolated: isolated || request.isolated,
    requirements: request.requirements ?? repeated?.requirements,
  };
  const root = requireDelegationRoot(coordinator, parent, prepared.request);
  prepared.request.contextTaskIds = sharedReportIds(
    request.contextTaskIds, root.id, coordinator.tasks,
    taskId => !delivery.review && request.task !== "review" && !delivery.sshDirectory &&
      !prepared.request.isolated && manages(coordinator, actorId, taskId),
  );
  if (prepared.request.contextTaskIds)
    prepared.request.requirements = { ...prepared.request.requirements, mcp: true };
  if (prepared.request.editing && !delivery.sshDirectory && !root.repository)
    root.repository = await coordinator.changes.repositoryOf(root.path);
  if (prepared.request.editing && !delivery.sshDirectory && !root.repository)
    throw new Error(t("core.editingNeedsGit"));
  const dependencyError = appliedDependencyError(
    coordinator.tasks,
    { rootId: root.id, requiresApplied: request.requiresApplied, sshDirectory: delivery.sshDirectory },
    (taskId) => manages(coordinator, actorId, taskId),
  );
  if (dependencyError) throw new Error(dependencyError);
  const routing = resolveDelegationEngine(
    coordinator,
    parent,
    prepared.request,
  );
  const task = createQueuedTask(
    coordinator,
    parent,
    root.id,
    prepared,
    routing,
    delivery,
  );
  task.writePaths = reserveEditScope(coordinator.tasks, {
    ...task, writePaths: request.writePaths ?? (task.editing ? repeated?.writePaths : undefined),
  });
  coordinator.saveTask(task);
  if (prepared.retriedTask) {
    const previousAttempt = coordinator.tasks.find(
      (task) => task.id === prepared.retriedTask!.id,
    );
    if (previousAttempt) evaluateTaskOutcome(coordinator, previousAttempt);
  }
  if (parent === coordinator.attendant)
    coordinator.handoff(task.id, "running", {
      title: request.prompt.trim().split("\n")[0]!.slice(0, 200),
      target: task.id,
    });
  void startQueuedTasks(coordinator);
  return task;
}

function prepareDelegationRequest(
  coordinator: DelegationContext,
  actorId: string,
  request: DelegationRequest,
  delivery: TaskDelivery,
) {
  if (
    request.dependsOn &&
    (!Array.isArray(request.dependsOn) ||
      request.dependsOn.length > 32 ||
      request.dependsOn.some(
        (id) =>
          !coordinator.tasks.some((task) => task.id === id) ||
          !manages(coordinator, actorId, id),
      ))
  )
    throw new Error(t("core.taskNotFound"));
  if (request.priority && !["normal", "low", "high"].includes(request.priority))
    throw new Error(t("models.routeInvalid"));
  const reason = request.reason?.trim() || undefined;
  const shouldUseDefaultTier =
    request.tier === "strong" &&
    request.task &&
    !strongTasks.includes(request.task) &&
    !reason &&
    !request.retryOf &&
    !delivery.escalatedFrom;
  if (shouldUseDefaultTier) request = { ...request, tier: undefined };
  const retriedTask = request.retryOf
    ? coordinator.tasks.find((task) => task.id === request.retryOf)
    : undefined;
  if (
    request.retryOf &&
    (!retriedTask || !manages(coordinator, actorId, retriedTask.id))
  )
    throw new Error(t("core.retryNotFound"));
  if(retriedTask?.state==="unknown" && retriedTask.recoveryId) throw new Error(t("execution.lostReply"));
  const name = normalizeAgentName(request.name);
  if (request.name !== undefined && !name)
    throw new Error(t("core.agentNameInvalid"));
  const group = normalizeGroup(request.group);
  return { request, reason, shouldUseDefaultTier, retriedTask, name, group };
}

function requireDelegationRoot(
  coordinator: DelegationContext,
  parent: Actor,
  request: DelegationRequest,
): Workspace["folders"][number] {
  if (coordinator.maxActors < 2)
    throw new Error(t("core.delegationNeedsAgents"));
  if (parent.depth >= coordinator.maxDepth)
    throw new Error(t("core.depthLimit", { max: coordinator.maxDepth }));
  if (!request.prompt.trim()) throw new Error(t("core.describeTask"));
  if (
    request.timeoutMs !== undefined &&
    (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1000)
  )
    throw new Error(t("core.timeoutInvalid"));
  const rootId =
    request.rootId ||
    parent.task?.rootId ||
    coordinator.conversation.workspace.activeRootId;
  const root = coordinator.conversation.workspace.folders.find(
    (folder) => folder.id === rootId || folder.name === rootId,
  );
  if (!root?.available) throw new Error(t("core.targetUnavailable"));
  if (
    request.editing &&
    (coordinator.conversation.mode === "plan" ||
      parent === coordinator.attendant ||
      (parent.task && !parent.task.editing))
  )
    throw new Error(t("core.planAnalysisOnly"));
  return root;
}

function resolveDelegationEngine(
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
  const eligibleEngines = availableEngines.filter(
    (engine) => !request.avoid?.includes(engine),
  );
  const engine =
    request.engine ||
    route?.engine ||
    (eligibleEngines.includes(fallback) ? fallback : eligibleEngines[0]) ||
    (availableEngines.includes(fallback)
      ? fallback
      : (availableEngines[0] ?? fallback));
  if (request.machineId && !availableEngines.includes(engine))
    throw new Error(t("execution.remoteRequired"));
  const refusal = coordinator.refusal(engine);
  if (refusal) throw new Error(refusal);
  const usesRequestedModel = engine === (request.engine || parent.engine);
  const allowedModels = coordinator.allowedModels(engine);
  if (usesRequestedModel && request.model)
    request = {
      ...request,
      model: coordinator.familyModel(engine, request.model),
    };
  if (
    usesRequestedModel &&
    request.model &&
    allowedModels &&
    !allowedModels.includes(request.model)
  )
    throw new Error(
      t("core.modelUnavailable", {
        model: request.model,
        models: allowedModels.join(", "),
      }),
    );
  return {
    engine,
    route,
    requestedModelSettings: usesRequestedModel
      ? { model: request.model, effort: request.effort }
      : {},
  };
}

function createQueuedTask(
  coordinator: DelegationContext,
  parent: Actor,
  rootId: string,
  prepared: ReturnType<typeof prepareDelegationRequest>,
  routing: ReturnType<typeof resolveDelegationEngine>,
  delivery: TaskDelivery,
): Task {
  const { request, reason, shouldUseDefaultTier, retriedTask, name, group } =
    prepared;
  const { engine, route, requestedModelSettings } = routing;
  const id = randomUUID();
  const createdAt = new Date(
    (coordinator.lastTaskAt = Math.max(Date.now(), coordinator.lastTaskAt + 1)),
  ).toISOString();
  return {
    id,
    name: agentName({ id, name }),
    ...(request.isolated && { isolated: true }),
    ...(request.machineId && { requestedMachineId: request.machineId, executionTarget: request.machineId }),
    ...(request.requirements && { requirements: request.requirements }),
    ...(request.contextTaskIds && { contextTaskIds: request.contextTaskIds }),
    ...(request.dependsOn?.length && {
      dependsOn: [...new Set(request.dependsOn)],
    }),
    ...(request.requiresApplied?.length && {
      requiresApplied: [...new Set(request.requiresApplied)],
    }),
    ...(request.priority && { priority: request.priority }),
    conversationId: coordinator.conversation.id,
    parentId: parent.id,
    engine,
    ...requestedModelSettings,
    ...(route
      ? {
          model: route.model,
          effort: route.effort,
          routeReason: shouldUseDefaultTier
            ? `strong override omitted without reason; ${route.reason}`
            : route.reason,
          routeTier: route.tier,
          shadowRoute: route.shadow,
        }
      : {}),
    ...(reason && request.tier === "strong" ? { tierReason: reason } : {}),
    ...(retriedTask ? { retryOf: retriedTask.id } : {}),
    ...(route &&
    (request.engine || request.avoid?.length || request.avoidFamilies?.length)
      ? {
          routeInput: {
            engine: request.engine,
            avoid: request.avoid,
            avoidFamilies: request.avoidFamilies,
          },
        }
      : {}),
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

function exhaustedGoalLimit(coordinator: DelegationContext) {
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
    for (const task of coordinator.tasks.filter(
      (queuedTask) =>
        queuedTask.state === "queued" &&
        (coordinator.maxActors < 2 || queuedTask.depth > coordinator.maxDepth),
    )) {
      await interruptTask(coordinator, task.id);
      report(coordinator, task);
    }
    while (!coordinator.closing) {
      const runningDelegates = [...coordinator.actors.values()].filter(
        (delegate) =>
          delegate.task &&
          !delegate.task.awaitingAuthentication &&
          !terminalStates.includes(delegate.task.state),
      ).length;
      if (runningDelegates >= coordinator.maxActors - 1) break;
      const now = Date.now();
      const task = orderedQueue(coordinator.tasks, now)
        .find(
          (candidate) =>
            dependencyStatus(coordinator, candidate) !== "waiting" &&
            coordinator.canStartTask?.(candidate) !== false,
        );
      if (!task) break;
      const limit = exhaustedGoalLimit(coordinator);
      const dependencyError = appliedDependencyError(coordinator.tasks, task);
      if (
        limit || dependencyError || dependencyStatus(coordinator, task) === "failed"
      ) {
        task.state = "cancelled";
        task.error = limit
          ? limitReachedNotice(limit)
          : dependencyError ?? t("execution.dependencyFailed");
        coordinator.saveTask(task);
        evaluateTaskOutcome(coordinator, task);
        report(coordinator, task);
        continue;
      }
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
  } finally {
    coordinator.pumping = false;
  }
}

async function runTask(
  coordinator: DelegationContext,
  actor: Actor,
): Promise<void> {
  const task = actor.task!;
  try {
    const root = coordinator.conversation.workspace.folders.find(
      (folder) => folder.id === task.rootId,
    )!;
    if (coordinator.executionMode?.() === "isolated") task.isolated = true;
    task.executionTarget ??= coordinator.delegateTarget?.(task);
    if (task.executionTarget) task.isolated = true;
    if (task.isolated || task.placementReason) coordinator.saveTask(task);
    if (task.editing && !task.changeSet && !task.sshDirectory) {
      task.changeSet = await coordinator.changes.prepare(root, {
        runActions: !task.isolated,
      });
      coordinator.saveTask(task);
    }
    await coordinator.open(
      actor,
      task.editing ? "code" : "plan",
      task.model,
      task.rootId,
    );
    if (actor.state === "cancelling") {
      task.state = actor.state = "cancelled";
      return;
    }
    const limit = exhaustedGoalLimit(coordinator);
    if (limit) {
      task.state = actor.state = "cancelled";
      task.error = limitReachedNotice(limit);
      return;
    }
    task.nativeId = actor.session!.id;
    task.model = actor.metrics?.model;
    task.effort = actor.metrics?.effort;
    task.state = "running";
    actor.state = "running";
    coordinator.saveTask(task);
    if (coordinator.closing) throw new Error(t("core.sessionClosing"));
    const prompt = delegationPrompt(task, root) + sharedReportContext(task, coordinator.tasks);
    await runDelegateTurns(coordinator, actor, task, prompt);
  } catch (error) {
    recordDelegateFailure(coordinator, actor, task, error);
  } finally {
    await finalizeDelegateTask(coordinator, actor, task);
  }
}

function delegationPrompt(
  task: Task,
  root: Workspace["folders"][number],
): string {
  if (task.sshDirectory) return task.prompt;
  if (task.isolated)
    return [task.prompt, "This is an isolated copy of one project without desktop MCP or Git history. Report any unavailable commands.",
      task.timeoutMs && ("Time limit in seconds: " + Math.ceil(task.timeoutMs / 1000)),
      "Return your findings and actual test commands/results."].filter(Boolean).join("\n");
  return `TASK ${agentLabel(task)}\nRoot: ${root.name}\nExecution directory: ${task.changeSet?.executionRoot || root.path}\n${task.changeSet?.setupLog?.startsWith("$ ") ? "The repository's worktree setup already ran here, so dependencies should be in place.\n" : ""}${task.timeoutMs ? `Time limit: ${Math.round(task.timeoutMs / 1000)} s; report partial progress before it runs out.\n` : ""}${task.prompt}\nReturn your findings and actual test commands/results. Coordinate using CodeBun tools.`;
}

async function runDelegateTurns(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
  prompt: string,
): Promise<void> {
  let turnResult: TurnResult;
  let questionIds: string[] = [];
  let timedOut = false;
  const deadline = task.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        void interruptTask(coordinator, task.id).catch(() => {});
      }, task.timeoutMs)
    : undefined;
  try {
    do {
      coordinator.resetTurn(actor);
      if (!task.dispatched) coordinator.log(actor, task.prompt, "user");
      task.dispatched = true;
      coordinator.saveTask(task);
      turnResult = await coordinator.runActorTurn(actor, prompt);
      await coordinator.flush();
      if (!actor.text && turnResult.text)
        coordinator.log(actor, turnResult.text, "assistant");
      for (const questionId of questionIds.splice(0))
        coordinator.settleAsk(
          questionId,
          turnResult.status,
          turnResult.text,
          agentName(task),
        );
      questionIds = actor.pendingCallQuestionIds?.splice(0) ?? [];
      for (const questionId of questionIds)
        coordinator.handoff(questionId, "running");
      prompt = actor.inbox.splice(0).join("\n");
    } while (
      prompt &&
      turnResult.status !== "cancelled" &&
      !coordinator.closing
    );
  } finally {
    clearTimeout(deadline);
    for (const questionId of [
      ...questionIds,
      ...(actor.pendingCallQuestionIds?.splice(0) ?? []),
    ])
      coordinator.settleAsk(
        questionId,
        "failed",
        t("core.taskClosed"),
        agentName(task),
      );
  }
  recordDelegateResult(coordinator, actor, task, turnResult, timedOut);
  if (task.changeSet)
    task.changeSet = await coordinator.changes.finish(task.changeSet, {
      runActions:
        !task.isolated &&
        coordinator.executionMode?.() !== "isolated" &&
        turnResult.status === "completed" &&
        !coordinator.closing,
    });
}

function recordDelegateResult(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
  turnResult: TurnResult,
  timedOut: boolean,
): void {
  task.result = turnResult.text;
  recordReviewResult(task, turnResult);
  task.state = turnResult.status;
  task.completedAt ??= new Date().toISOString();
  task.nativeId = actor.session!.id || task.nativeId;
  if (timedOut) {
    task.error = t("core.taskTimedOut", {
      seconds: Math.round(task.timeoutMs! / 1000),
    });
    coordinator.store.event(coordinator.conversation.id, actor.id, "error", {
      version: 2,
      message: task.error,
      state: task.state,
      engine: task.engine,
      projectId: task.rootId,
    });
  }
  actor.state = turnResult.status;
}

function recordDelegateFailure(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
  error: unknown,
): void {
  if (actor.state === "cancelling" && !task.dispatched) {
    task.state = actor.state = "cancelled";
    return;
  }
  const loginError = authenticationError(
    error,
    task.engine,
    coordinator.engineProfile(task.engine).name,
  );
  task.error = errorMessage(loginError || error);
  task.awaitingAuthentication = !!loginError && !task.dispatched;
  task.state = task.awaitingAuthentication
    ? "waiting"
    : error instanceof OutcomeUnknownError
      ? "unknown"
      : "failed";
  actor.state = task.state;
  coordinator.store.event(coordinator.conversation.id, actor.id, "error", {
    version: 2,
    message: task.error,
    state: task.state,
    engine: task.engine,
    projectId: task.rootId,
  });
  coordinator.saveTask(task);
  if (loginError) coordinator.requestLogin(task.engine);
}

async function finalizeDelegateTask(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
): Promise<void> {
  await coordinator.flush();
  if (
    task.changeSet &&
    !task.changeSet.resultCommit &&
    !task.awaitingAuthentication
  )
    task.changeSet = await coordinator.changes
      .finish(task.changeSet, { runActions: false })
      .catch(() => task.changeSet!);
  if (task.dispatched && actor.session) {
    task.model = actor.session.capabilities.selectedModel ?? task.model;
    task.effort = actor.session.capabilities.effort ?? task.effort;
  }
  await actor.session?.close().catch(() => {});
  coordinator.activity.delete(actor.id);
  coordinator.endNativeAgents(actor, true);
  await escalate(
    coordinator,
    task,
    evaluateTaskOutcome(coordinator, task, false),
  );
  actor.busy = undefined;
  coordinator.saveTask(task);
  const reviewed =
    task.review &&
    coordinator.tasks.find(
      (candidate) => candidate.id === task.review!.reviewTarget,
    );
  if (reviewed) evaluateTaskOutcome(coordinator, reviewed);
  report(coordinator, task);
  if (
    coordinator.reviewDeliveries &&
    !hasReplacementTask(coordinator, task) &&
    task.editing &&
    task.state === "completed" &&
    task.changeSet?.resultCommit &&
    task.changeSet.patch?.trim()
  )
    void requestReview(coordinator, { taskId: task.id }).catch((error) => {
      coordinator.notice = errorMessage(error);
      coordinator.notify();
    });
  void startQueuedTasks(coordinator);
}

export function requestReview(
  coordinator: DelegationContext,
  target: ReviewTarget,
): Promise<Task> {
  return requestIndependentReview(coordinator, target, spawn);
}

export function decideReviewFinding(
  coordinator: DelegationContext,
  reviewId: string,
  findingId: string,
  action: "fix" | "invalidate",
): Promise<void> {
  return decideIndependentReviewFinding(
    coordinator,
    { reviewId, findingId, action },
    message,
  );
}

export function callOf(
  coordinator: DelegationContext,
  task: Task,
): string | undefined {
  let parent = task.parentId;
  while (!parent.startsWith("call:")) {
    const ancestor = coordinator.tasks.find(
      (candidate) => candidate.id === parent,
    );
    if (!ancestor) return;
    parent = ancestor.parentId;
  }
  return parent;
}

function report(coordinator: DelegationContext, task: Task): void {
  const call = callOf(coordinator, task);
  const outcome = taskOutcome(coordinator, task, !call);
  if (call) {
    if (call !== coordinator.attendant?.id) return;
    if (task.parentId === call) {
      if (!coordinator.handoff(task.id, task.state)) return;
      coordinator.handoffs.delete(task.id);
      if (coordinator.attendant.state !== "cancelling") {
        coordinator.callTaskNotices.set(task.id, outcome);
        coordinator.tellCall(outcome);
      }
    } else if (coordinator.attendant.state !== "cancelling") {
      const parent = coordinator.actors.get(task.parentId);
      if (
        parent?.task &&
        parent.task.state !== "cancelling" &&
        !terminalStates.includes(parent.task.state) &&
        coordinator.callTaskNotices.get(task.id) !== outcome
      ) {
        coordinator.callTaskNotices.set(task.id, outcome);
        parent.inbox.push(outcome);
      }
    }
    return;
  }
  if (
    coordinator.attendant?.callTarget === task.id &&
    coordinator.attendant.state !== "cancelling"
  )
    coordinator.tellCall(
      `${agentName(task)} ended its task and takes no more requests.\n${outcome}`,
    );
  queueTaskReport(coordinator.main, task, outcome);
  coordinator.closeSegment(coordinator.main);
  coordinator.log(
    coordinator.main,
    task.error
      ? describeTaskOutcome(task)
      : task.result || t(`state.${task.state}`),
    "assistant",
    task.engine,
    coordinator.taskIdentity(task),
  );
}

export async function interruptTask(
  coordinator: DelegationContext,
  id: string,
): Promise<void> {
  let task = id
    ? coordinator.tasks.find(
        (candidate) => candidate.id === id || candidate.id.startsWith(id),
      )
    : undefined;
  if (!task) throw new Error(t("core.taskNotFound"));
  if (task.awaitingAuthentication) {
    await coordinator.actors.get(task.id)?.busy;
    task = coordinator.tasks.find((candidate) => candidate.id === task!.id)!;
  }
  if (task.state === "queued" || task.awaitingAuthentication) {
    task.awaitingAuthentication = false;
    task.state = "cancelled";
    task.error = undefined;
    coordinator.actors.delete(task.id);
    coordinator.saveTask(task);
    evaluateTaskOutcome(coordinator, task);
    if (callOf(coordinator, task)) report(coordinator, task);
    if (
      !coordinator.tasks.some(
        (candidate) =>
          candidate.engine === task!.engine && candidate.awaitingAuthentication,
      ) &&
      !coordinator.loginRequests.some(
        (request) => request.engine === task!.engine && request.connection,
      )
    )
      coordinator.dismissLogin(task.engine);
    return;
  }
  const actor = coordinator.actors.get(task.id);
  if (actor) actor.stopRequested = true;
  if (actor?.state === "starting") {
    actor.state = actor.task!.state = "cancelling";
    coordinator.saveTask(actor.task!);
    return;
  }
  if (!actor?.session) {
    if (task.state === "starting") throw new Error(t("core.waitTaskStart"));
    if (task.state === "unknown") {
      task.state = "cancelled";
      coordinator.saveTask(task);
    }
    return;
  }
  const live = actor.task!;
  if (terminalStates.includes(live.state)) return;
  coordinator.denyPending(actor);
  live.state = "cancelling";
  coordinator.saveTask(live);
  try {
    await actor.session.interrupt();
    await actor.busy;
  } catch (error) {
    live.state = "unknown";
    live.error = errorMessage(error);
    coordinator.store.event(coordinator.conversation.id, actor.id, "error", {
      version: 2,
      message: live.error,
      state: live.state,
      engine: live.engine,
      projectId: live.rootId,
    });
    coordinator.saveTask(live);
    throw error;
  }
}

export function manages(
  coordinator: DelegationContext,
  actorId: string,
  taskId: string,
): boolean {
  const actor = requireActor(coordinator, actorId);
  if (actor === coordinator.main) return true;
  let task = coordinator.tasks.find((candidate) => candidate.id === taskId);
  while (task) {
    if (task.parentId === actorId) return true;
    task = coordinator.tasks.find(
      (candidate) => candidate.id === task!.parentId,
    );
  }
  return false;
}

export async function waitTask(
  coordinator: DelegationContext,
  actorId: string,
  id: string,
  timeoutMs = 10000,
): Promise<Task> {
  requireActor(coordinator, actorId);
  if (!manages(coordinator, actorId, id))
    throw new Error(t("core.waitOwnOnly"));
  const end = Date.now() + Math.min(Math.max(timeoutMs, 0), 10000);
  while (true) {
    let task = coordinator.tasks.find((candidate) => candidate.id === id);
    while (task?.escalatedTo && terminalStates.includes(task.state))
      task = coordinator.tasks.find(
        (candidate) => candidate.id === task!.escalatedTo,
      );
    if (!task) throw new Error(t("core.taskNotFound"));
    const ended =
      terminalStates.includes(task.state) &&
      !coordinator.actors.get(task.id)?.busy;
    if (ended && coordinator.attendant?.id === actorId) {
      const notice = coordinator.callTaskNotices.get(task.id);
      const index =
        notice === undefined ? -1 : coordinator.attendant.inbox.indexOf(notice);
      if (index >= 0) coordinator.attendant.inbox.splice(index, 1);
      coordinator.callTaskNotices.delete(task.id);
    }
    if (ended) return task;
    if (Date.now() >= end)
      return terminalStates.includes(task.state)
        ? { ...task, state: "running" as const }
        : task;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        coordinator.off("change", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(300, end - Date.now()));
      coordinator.once("change", done);
    });
  }
}

export function message(
  coordinator: DelegationContext,
  actorId: string,
  targetId: string,
  text: string,
  origin: "agent" | "user" = "agent",
): { queued: boolean } {
  const sender = requireActor(coordinator, actorId);
  if (sender.sideQuestion) throw new Error(t("btw.readOnly"));
  if (origin === "user" && sender !== coordinator.main)
    throw new Error(t("core.userMessageOnlyPrincipal"));
  const target =
    targetId === "principal"
      ? coordinator.main
      : coordinator.actors.get(targetId);
  if (
    !target &&
    coordinator.tasks.some(
      (task) => task.id === targetId && task.state === "queued",
    )
  )
    throw new Error(`${t("state.queued")}. ${t("core.waitTaskStart")}`);
  if (!target) throw new Error(t("core.agentNotFound"));
  if (target.task?.sshDirectory) throw new Error(t("core.taskClosed"));
  if (target.task?.state === "cancelling")
    throw new Error(t("state.cancelling"));
  if (target.task && terminalStates.includes(target.task.state))
    throw new Error(t("core.taskClosed"));
  if (origin === "user") {
    target.inbox.push(`[${t("core.userName")}]\n${JSON.stringify(text)}`);
    coordinator.closeSegment(target);
    coordinator.store.addMessage(
      coordinator.conversation.id,
      target.id,
      "user",
      text,
    );
    coordinator.notify();
    return { queued: true };
  }
  const author = coordinator.identity(sender);
  target.inbox.push(coordinator.inboxMessage(author, text));
  coordinator.closeSegment(target);
  coordinator.log(target, text, "assistant", sender.engine, author);
  return { queued: true };
}

function describeTaskOutcome(task: Task, preview = false): string {
  const report = preview && task.result ? reportPreview(task.result) : task.result;
  return [t(`state.${task.state}`), task.error, report]
    .filter(Boolean)
    .join("\n");
}

function taskOutcome(coordinator: DelegationContext, task: Task, preview: boolean): string {
  const next =
    task.escalatedTo &&
    coordinator.tasks.find((candidate) => candidate.id === task.escalatedTo);
  return coordinator.inboxMessage(
    coordinator.taskIdentity(task),
    `${describeTaskOutcome(task, preview)}${next ? `\n${t("core.escalated", { name: agentLabel(next), id: next.id, tier: next.tier ?? "" })}` : ""}`.trim(),
  );
}

async function escalate(
  coordinator: DelegationContext,
  task: Task,
  outcome?: TaskOutcome,
): Promise<void> {
  if (
    task.sshDirectory ||
    task.state === "unknown" ||
    task.infrastructureFailure
  )
    return;
  if (
    !coordinator.autoEscalate ||
    !outcome ||
    coordinator.closing ||
    hasReplacementTask(coordinator, task)
  )
    return;
  if (coordinator.actors.get(task.id)?.stopRequested) return;
  let depth = 0;
  for (
    let attempt: Task | undefined = task;
    attempt?.escalatedFrom;
    attempt = coordinator.tasks.find(
      (earlier) => earlier.id === attempt!.escalatedFrom,
    )
  )
    depth++;
  const tier = nextTier(task, outcome, depth);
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
  if (
    !previewRoute?.tier ||
    !task.routeTier ||
    tierRank[previewRoute.tier] <= tierRank[task.routeTier]
  )
    return;
  const live = coordinator.actors.get(task.parentId);
  const parent =
    live &&
    (live.depth > 0 ||
      live === coordinator.main ||
      live === coordinator.attendant)
      ? live.id
      : task.depth === 1
        ? coordinator.main.id
        : undefined;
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
