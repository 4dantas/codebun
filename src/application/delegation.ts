import { t } from "../i18n/core";
import { outcomeStats as summarizeOutcomes } from "../domain/models/outcomes";
import { type RouteCandidate } from "../domain/models/select";
import { type TaskKind } from "../domain/models/types";
import type { Actor } from "./actor";
import type { LoginConnection, LoginRequest } from "../domain/authentication";
import type { ChangeIntegration } from "../ports/change-integration";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { ReadReviewGuide } from "../ports/review-guide";
import type { CoordinatorStore } from "../ports/persistence";
import { decideIndependentReviewFinding, requestIndependentReview, type ReviewTarget } from "./delegation-review";
import type { SessionTarget } from "./session-opening";
import type { Conversation, Delegation, EngineId, Message, Mode, QueuedMessage, SessionOptions, Task, ToolStep, TurnResult } from "../domain/types";
import { terminalStates } from "../domain/types";
import { spawn } from "./delegation-spawn";
import { message } from "./delegation-messages";

export { spawn } from "./delegation-spawn";
export { startQueuedTasks } from "./delegation-queue";
export { interruptTask, waitTask } from "./delegation-control";
export { type AgentMessage, message } from "./delegation-messages";
export { latestReview } from "./delegation-review";
export { outcomeSummary, reevaluateReviewedTasks } from "./delegation-routing";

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
    target?: SessionTarget,
  ) => Promise<SessionOptions>;
  resetTurn: (actor: Actor) => void;
  runActorTurn: (actor: Actor, prompt: string) => Promise<TurnResult>;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
  ) => void;
  logAuthored: (actor: Actor, text: string, sender: NonNullable<Message["sender"]>) => void;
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
