import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import type { OrderedWrites } from "./ordered-writes";
import type { Actor } from "./actor";
import type { LoginConnection } from "../domain/authentication";
import type { ChangeIntegration } from "../ports/change-integration";
import {
  finishGoal,
  pauseGoal as pausedGoal,
  resumeGoal as resumedGoal,
  resumeGoalPrompt,
  setGoalSteps,
  startGoal,
} from "../domain/goal";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { CoordinatorStore } from "../ports/persistence";
import { send } from "./principal-turns";
import type { SessionInstructions, SessionSettings } from "./session-opening";
import type {
  Conversation,
  EngineId,
  GoalState,
  GoalStep,
  GoalStepStatus,
  Message,
  Mode,
  PlanProposal,
  QueuedMessage,
  RunSettings,
  SessionOptions,
  Task,
  ToolStep,
  TurnResult,
} from "../domain/types";
import { settledStates } from "../domain/types";

export { removeQueuedMessage, resumeQueue, send, sendNow, steer, submitMessage } from "./principal-turns";

export interface GoalTurnsContext {
  conversation: Conversation;
  requireActor: (actorId: string) => Actor;
  readonly main: Actor;
  turnHadSignal: boolean;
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
    sender?: Message["sender"],
  ) => void;
  resetTurn: (actor: Actor) => void;
  runActorTurn: (actor: Actor, prompt: string) => Promise<TurnResult>;
  readonly changes: ChangeIntegration;
  requestedModel: () => string | undefined;
  open: (
    actor: Actor,
    mode: Mode,
    model?: string,
    rootId?: string,
    settings?: SessionSettings,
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
    compact?: boolean,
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

export function goalStatus(coordinator: GoalTurnsContext): GoalState | undefined {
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
  coordinator.turnHadSignal = true;
  coordinator.conversation.goal = setGoalSteps(goal, steps);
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
  coordinator.conversation.goal = finishGoal(goal, status, evidence);
  return saveGoalUpdate(coordinator, actor);
}

function requireGoalPrincipal(coordinator: GoalTurnsContext, actorId: string): Actor {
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

function saveGoalUpdate(coordinator: GoalTurnsContext, actor: Actor): GoalState {
  coordinator.store.saveConversation(coordinator.conversation);
  coordinator.store.event(coordinator.conversation.id, actor.id, "goal", coordinator.conversation.goal!);
  coordinator.notify();
  return coordinator.conversation.goal!;
}

export async function pauseGoal(coordinator: GoalTurnsContext): Promise<void> {
  if (coordinator.conversation.goal) {
    coordinator.conversation.goal = pausedGoal(coordinator.conversation.goal);
    coordinator.store.saveConversation(coordinator.conversation);
    coordinator.notify();
  }
  await coordinator.stopMain();
}

export async function removeGoal(coordinator: GoalTurnsContext): Promise<void> {
  if (coordinator.main.busy || coordinator.conversation.goal?.status === "active")
    await coordinator.stopMain();
  const { goal: _removedGoal, ...conversationWithoutGoal } = coordinator.conversation;
  coordinator.conversation = {
    ...conversationWithoutGoal,
    ...(conversationWithoutGoal.mode === "goal" ? { mode: "auto" as const } : {}),
  };
  coordinator.store.saveConversation(coordinator.conversation);
  coordinator.notify();
}

export async function clearGoalForNew(coordinator: GoalTurnsContext): Promise<void> {
  if (coordinator.main.busy || coordinator.conversation.goal?.status === "active")
    await coordinator.stopMain();
  const { goal: _removedGoal, ...conversationWithoutGoal } = coordinator.conversation;
  coordinator.conversation = { ...conversationWithoutGoal, mode: "goal" };
  coordinator.store.saveConversation(coordinator.conversation);
  coordinator.notify();
}

export function proposePlanExit(
  coordinator: GoalTurnsContext,
  actorId: string,
  proposal: {
    summary: string;
    recommendedMode: "auto" | "goal";
    goalObjective?: string;
    steps?: Array<{
      id?: string;
      title: string;
      status?: GoalStepStatus;
      note?: string;
    }>;
  },
): PlanProposal {
  requireGoalPrincipal(coordinator, actorId);
  if (coordinator.conversation.mode !== "plan")
    throw new Error(t("core.planModeRequired"));
  const summary =
    typeof proposal?.summary === "string" ? proposal.summary.trim() : "";
  if (!summary) throw new Error(t("goal.evidenceRequired"));
  const recommendedMode = proposal.recommendedMode === "goal" ? "goal" : "auto";
  const goalObjective =
    typeof proposal.goalObjective === "string"
      ? proposal.goalObjective.trim() || undefined
      : undefined;
  const steps = normalizeProposedSteps(proposal.steps);
  coordinator.turnHadSignal = true;
  coordinator.planProposal = {
    id: randomUUID(),
    summary,
    recommendedMode,
    ...(goalObjective ? { goalObjective } : {}),
    ...(steps?.length ? { steps } : {}),
    createdAt: new Date().toISOString(),
  };
  coordinator.notify();
  return coordinator.planProposal;
}

function normalizeProposedSteps(
  proposedSteps: Parameters<typeof proposePlanExit>[2]["steps"],
): GoalStep[] | undefined {
  if (!Array.isArray(proposedSteps) || !proposedSteps.length) return undefined;
  return proposedSteps.slice(0, 24).flatMap((step, index) => {
    const title =
      typeof step?.title === "string" ? step.title.trim() : "";
    if (!title) return [];
    const status =
      step.status &&
      ["pending", "in_progress", "done", "blocked"].includes(step.status)
        ? step.status
        : "pending";
    const note =
      typeof step.note === "string"
        ? step.note.trim() || undefined
        : undefined;
    return [
      {
        id:
          (typeof step.id === "string" && step.id.trim()) ||
          `step-${index + 1}`,
        title,
        status,
        ...(note ? { note } : {}),
      },
    ];
  });
}

export async function applyPlanDecision(
  coordinator: GoalTurnsContext,
  decision: {
    mode: "auto" | "goal" | "stay";
    objective?: string;
    execute?: boolean;
  },
): Promise<void> {
  const proposal = coordinator.planProposal;
  if (decision.mode === "stay") {
    coordinator.planProposal = undefined;
    coordinator.notify();
    return;
  }
  if (coordinator.main.busy) await coordinator.stopMain();
  coordinator.planProposal = undefined;
  await coordinator.configure({ mode: decision.mode });
  const objective =
    decision.objective?.trim() ||
    proposal?.goalObjective ||
    proposal?.summary ||
    coordinator.conversation.title;
  if (decision.mode === "goal") {
    let goal = startGoal(objective, new Date());
    if (proposal?.steps?.length) goal = setGoalSteps(goal, proposal.steps);
    coordinator.conversation.goal = goal;
    coordinator.store.saveConversation(coordinator.conversation);
  }
  coordinator.notify();
  if (decision.execute !== false) {
    const prompt = [t("core.planApproved"), proposal?.summary || objective]
      .filter(Boolean)
      .join("\n\n");
    await send(coordinator, prompt);
  }
}

export async function resumeGoal(coordinator: GoalTurnsContext): Promise<void> {
  if (!coordinator.conversation.goal) throw new Error(t("core.noGoalToResume"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeGoal"));
  if (coordinator.main.busy) throw new Error(t("core.goalRunning"));
  if (coordinator.conversation.mode !== "goal") await coordinator.configure({ mode: "goal" });
  coordinator.conversation.goal = resumedGoal(coordinator.conversation.goal);
  coordinator.store.saveConversation(coordinator.conversation);
  await send(coordinator, resumeGoalPrompt);
}
