import { applyGoalBudget, exhaustedLimit, limitReachedNotice, pauseGoalAndCancelChecks, stopVerification, verifyGoal } from "./goal-verification";
import { t } from "../i18n/core";
import type { OrderedWrites } from "./ordered-writes";
import type { Actor } from "./actor";
import type { LoginConnection } from "../domain/authentication";
import type { ChangeIntegration } from "../ports/change-integration";
import { finishGoal, resumeGoal as resumedGoal, resumeGoalPrompt, setGoalSteps } from "../domain/goal";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { CoordinatorStore } from "../ports/persistence";
import { send } from "./principal-turns";
import type { SessionInstructions, SessionTarget } from "./session-opening";
import type { Conversation, EngineId, GoalState, GoalStepStatus, Mode, PlanProposal, QueuedMessage, RunSettings, SessionOptions, Task, ToolStep, TurnResult } from "../domain/types";
import { settledStates } from "../domain/types";

export { proposePlanExit, applyPlanDecision } from "./plan-decisions";
export {
  removeQueuedMessage,
  resumeQueue,
  send,
  sendNow,
  steer,
  submitMessage,
} from "./principal-turns";

export interface GoalTurnsContext {
  canControlComputer(): boolean;
  canUseAutopilot(): boolean;
  remotePrincipal(): boolean;
  conversation: Conversation;
  requireActor: (actorId: string) => Actor;
  readonly main: Actor;
  turnHadSignal: boolean;
  lastRecordedPromptId: number | undefined;
  readonly store: CoordinatorStore;
  readonly writes: OrderedWrites;
  notify: () => void;
  readonly tasks: Task[];
  stopMain: (options?: { keepTasks?: boolean }) => Promise<void>;
  planProposal: PlanProposal | undefined;
  configure: (
    settings: RunSettings & { model?: string; mode?: Mode },
  ) => Promise<void>;
  queuedMessages: QueuedMessage[];
  settleAsk: (
    id: string,
    state: string,
    outcome?: string,
    who?: string,
  ) => void;
  closing: boolean;
  switching: boolean;
  closeSegment: (actor: Actor) => void;
  notice: string;
  queuePaused: boolean;
  attendant: Actor | undefined;
  readonly handoffs: Map<string, { row: number; step: ToolStep }>;
  readonly restoring: boolean;
  refusal: (engine: EngineId) => string | undefined;
  closePrincipalSession: (actor: Actor) => Promise<void>;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
  ) => void;
  resetTurn: (actor: Actor) => void;
  runActorTurn: (actor: Actor, prompt: string) => Promise<TurnResult>;
  readonly changes: ChangeIntegration;
  requestedModel: () => string | undefined;
  succeedingModel: () => string | undefined;
  open: (
    actor: Actor,
    mode: Mode,
    target?: SessionTarget,
  ) => Promise<SessionOptions>;
  readonly unconfirmed: boolean;
  remember: (automatic: boolean) => void;
  refreshDelegationUsage: () => void;
  lastRow: () => number;
  handoff: (
    id: string,
    state: string,
    start?: Pick<ToolStep, "title" | "target">,
  ) => boolean;
  context: (
    actor: Actor,
    after?: number,
    exclude?: number,
    options?: { pendingReports?: ReadonlyMap<string, string> },
  ) => string;
  orchestration: (mode?: Mode) => string;
  sessionInstructions: (actor: Actor) => {
    text: string;
    digest: string;
    record: boolean;
  };
  readonly flush: () => Promise<void>;
  rememberSessionInstructions: (
    actor: Actor,
    context: SessionInstructions,
  ) => void;
  said: (actor: Actor, after: number) => string[];
  readonly engineProfile: EngineProfileLookup;
  requestLogin: (engine: EngineId, connection?: LoginConnection) => void;
  readonly activity: Map<string, ToolStep & { at: number }>;
  endNativeAgents: (actor: Actor, all?: boolean) => void;
}

export function goalStatus(
  coordinator: GoalTurnsContext,
): GoalState | undefined {
  return coordinator.conversation.goal;
}

export function updateGoalSteps(
  coordinator: GoalTurnsContext,
  actorId: string,
  steps: Array<{
    id?: string;
    title: string;
    status: GoalStepStatus;
    note?: string;
  }>,
): GoalState {
  const actor = requireGoalPrincipal(coordinator, actorId);
  const goal = requireActiveGoalMode(coordinator);
  coordinator.conversation.goal = setGoalSteps(goal, steps);
  stopVerification(goal);
  return saveGoalUpdate(coordinator, actor);
}

export function verifyAndCompleteGoal(
  coordinator: GoalTurnsContext,
  actorId: string,
  evidence: string,
  remote?: GoalState["checks"],
) {
  const actor = requireGoalPrincipal(coordinator, actorId);
  const goal = requireActiveGoalMode(coordinator);
  if (goal.status !== "active" || !evidence.trim())
    throw new Error(t("goal.mustBeActive"));
  if (coordinator.tasks.some((task) => !settledStates.includes(task.state)))
    throw new Error(t("core.goalPendingTasks"));
  const limit = exhaustedLimit(goal);
  if (limit) throw new Error(limitReachedNotice(limit));
  return finishVerifiedGoal(coordinator, { actor, goal, evidence, remote });
}

const hasUnsettledTasks = (coordinator: GoalTurnsContext) =>
  coordinator.tasks.some((task) => !settledStates.includes(task.state));

function isSuperseded(coordinator: GoalTurnsContext, actor: Actor, goal: GoalState) {
  return coordinator.main !== actor ||
    goal !== coordinator.conversation.goal ||
    coordinator.closing ||
    coordinator.switching;
}

async function finishVerifiedGoal(
  coordinator: GoalTurnsContext,
  request: {
    actor: Actor;
    goal: GoalState;
    evidence: string;
    remote?: GoalState["checks"];
  },
) {
  const { actor, goal, evidence, remote } = request;
  await verifyGoal(coordinator, goal, remote);
  if (isSuperseded(coordinator, actor, goal) || hasUnsettledTasks(coordinator))
    throw new Error(t("core.goalPendingTasks"));
  coordinator.conversation.goal = finishGoal(goal, "complete", evidence);
  return saveGoalUpdate(coordinator, actor);
}

export function updateGoal(
  coordinator: GoalTurnsContext,
  actorId: string,
  status: "complete" | "blocked",
  evidence: string,
): GoalState {
  const actor = requireGoalPrincipal(coordinator, actorId);
  const goal = requireActiveGoalMode(coordinator);
  if (
    status === "complete" &&
    coordinator.tasks.some((task) => !settledStates.includes(task.state))
  )
    throw new Error(t("core.goalPendingTasks"));
  if (status === "complete") {
    const required = applyGoalBudget(coordinator, goal);
    const limit = exhaustedLimit(goal);
    if (limit) throw new Error(limitReachedNotice(limit));
    if (required.length)
      throw new Error(
        t("goal.failedCheck", { command: required[0].join(" ") }),
      );
  }
  coordinator.conversation.goal = finishGoal(goal, status, evidence);
  stopVerification(goal);
  return saveGoalUpdate(coordinator, actor);
}

export function requireGoalPrincipal(
  coordinator: GoalTurnsContext,
  actorId: string,
): Actor {
  const actor = coordinator.requireActor(actorId);
  if (actor !== coordinator.main) throw new Error(t("core.goalOnlyPrincipal"));
  return actor;
}

function requireActiveGoalMode(coordinator: GoalTurnsContext): GoalState {
  const goal = coordinator.conversation.goal;
  if (coordinator.conversation.mode !== "goal" || !goal)
    throw new Error(t("core.noActiveGoal"));
  return goal;
}

function saveGoalUpdate(
  coordinator: GoalTurnsContext,
  actor: Actor,
): GoalState {
  coordinator.store.saveConversation(coordinator.conversation);
  coordinator.store.event(
    coordinator.conversation.id,
    actor.id,
    "goal",
    coordinator.conversation.goal!,
  );
  coordinator.notify();
  return coordinator.conversation.goal!;
}

export async function pauseGoal(coordinator: GoalTurnsContext): Promise<void> {
  if (coordinator.conversation.goal) {
    coordinator.conversation.goal = pauseGoalAndCancelChecks(coordinator.conversation.goal);
    coordinator.store.saveConversation(coordinator.conversation);
    coordinator.notify();
  }
  await coordinator.stopMain();
}

export async function removeGoal(coordinator: GoalTurnsContext): Promise<void> {
  if (
    coordinator.main.busy ||
    coordinator.conversation.goal?.status === "active"
  )
    await coordinator.stopMain();
  const { goal: _removedGoal, ...conversationWithoutGoal } =
    coordinator.conversation;
  coordinator.conversation = {
    ...conversationWithoutGoal,
    ...(conversationWithoutGoal.mode === "goal"
      ? { mode: "auto" as const }
      : {}),
  };
  coordinator.store.saveConversation(coordinator.conversation);
  if (coordinator.store.preference("mode") === "goal")
    coordinator.store.setPreference("mode", "auto");
  coordinator.notify();
}

export async function clearGoalForNew(
  coordinator: GoalTurnsContext,
): Promise<void> {
  if (
    coordinator.main.busy ||
    coordinator.conversation.goal?.status === "active"
  )
    await coordinator.stopMain();
  const { goal: _removedGoal, ...conversationWithoutGoal } =
    coordinator.conversation;
  coordinator.conversation = { ...conversationWithoutGoal, mode: "goal" };
  coordinator.store.saveConversation(coordinator.conversation);
  coordinator.notify();
}

export async function resumeGoal(coordinator: GoalTurnsContext): Promise<void> {
  if (!coordinator.conversation.goal) throw new Error(t("core.noGoalToResume"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeGoal"));
  if (coordinator.main.busy) throw new Error(t("core.goalRunning"));
  if (coordinator.conversation.mode !== "goal")
    await coordinator.configure({ mode: "goal" });
  coordinator.conversation.goal = resumedGoal(coordinator.conversation.goal);
  coordinator.store.saveConversation(coordinator.conversation);
  await send(coordinator, resumeGoalPrompt);
}
