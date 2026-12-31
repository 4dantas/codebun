import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import type { Actor } from "./actor";
import type { LoginConnection } from "../domain/authentication";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { CoordinatorStore } from "../ports/persistence";
import type { SessionTarget } from "./session-opening";
import type {
  Conversation,
  EngineId,
  Message,
  Mode,
  QueuedMessage,
  SessionOptions,
  Task,
  ToolStep,
  TurnResult,
} from "../domain/types";
import { errorMessage } from "../domain/types";

export {
  assistantReplies,
  callPending,
  callTurn,
  closeCall,
  interruptCall,
  lastRow,
  openCall,
  recordDictation,
  requestCallEnd,
} from "./call-session";

export interface VoiceHandoffsContext {
  readonly store: CoordinatorStore;
  readonly conversation: Conversation;
  attendant: Actor | undefined;
  readonly handoffs: Map<string, { row: number; step: ToolStep }>;
  closeSegment: (actor: Actor) => void;
  notify: () => void;
  readonly emit: (event: string, ...args: unknown[]) => boolean;
  requireActor: (actorId: string) => Actor;
  readonly switching: boolean;
  readonly main: Actor;
  refusal: (engine: EngineId) => string | undefined;
  readonly queuedMessages: QueuedMessage[];
  readonly notice: string;
  submitMessage: (
    text: string,
    editable?: Pick<QueuedMessage, "draft" | "attachments" | "questionId">,
  ) => Promise<boolean>;
  readonly actors: Map<string, Actor>;
  message: (
    actorId: string,
    targetId: string,
    text: string,
    origin?: "agent" | "user",
  ) => { queued: boolean };
  readonly closing: boolean;
  readonly tasks: Task[];
  open: (
    actor: Actor,
    mode: Mode,
    target?: SessionTarget,
  ) => Promise<SessionOptions>;
  readonly engineProfile: EngineProfileLookup;
  requestLogin: (engine: EngineId, connection?: LoginConnection) => void;
  resetTurn: (actor: Actor) => void;
  runActorTurn: (actor: Actor, prompt: string) => Promise<TurnResult>;
  endToolActivities: (actor: Actor) => void;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
  ) => void;
  readonly flush: () => Promise<void>;
  context: (
    actor: Actor,
    after?: number,
    exclude?: number,
    compact?: boolean,
  ) => string;
  identity: (actor: Actor) => NonNullable<Message["sender"]>;
  readonly activity: Map<string, ToolStep & { at: number }>;
  endNativeAgents: (actor: Actor, all?: boolean) => void;
  callOf: (task: Task) => string | undefined;
  interruptTask: (id: string) => Promise<void>;
  readonly callTaskNotices: Map<string, string>;
}

export function handoff(
  coordinator: VoiceHandoffsContext,
  id: string,
  state: string,
  start?: Pick<ToolStep, "title" | "target">,
): boolean {
  const actor = coordinator.attendant;
  const existingHandoff = coordinator.handoffs.get(id);
  if (!actor || (!existingHandoff && !start)) return false;
  const step: ToolStep = {
    ...(existingHandoff?.step ?? { ...start!, kind: "delegate" }),
    state,
  };
  const text = JSON.stringify(step);
  if (existingHandoff) {
    existingHandoff.step = step;
    coordinator.store.updateMessage(existingHandoff.row, text);
  } else {
    coordinator.closeSegment(actor);
    coordinator.handoffs.set(id, {
      step,
      row: coordinator.store.addMessage(
        coordinator.conversation.id,
        actor.id,
        { role: "tool", content: text, engine: actor.engine },
      ),
    });
  }
  coordinator.notify();
  return true;
}

export function tellCall(coordinator: VoiceHandoffsContext, text: string): void {
  coordinator.attendant?.inbox.push(text);
  coordinator.emit("callNotice");
}

export interface AskSettlement {
  id: string;
  state: string;
  outcome?: string;
  respondent?: string;
}

export function settleAsk(
  coordinator: VoiceHandoffsContext,
  { id, state, outcome = "", respondent = "The main session" }: AskSettlement,
): void {
  const title = coordinator.handoffs.get(id)?.step.title ?? "";
  if (!handoff(coordinator, id, state)) return;
  coordinator.handoffs.delete(id);
  tellCall(
    coordinator,
    `${respondent} ${state === "completed" ? "finished" : state} what you asked ("${title.slice(0, 200)}"). ${state === "completed" ? "Its answer" : "Detail"}: ${outcome.trim().slice(-2000) || "(nothing written)"}`,
  );
}

export function askPrincipal(
  coordinator: VoiceHandoffsContext,
  actorId: string,
  message: string,
): { state: string; note: string } {
  if (coordinator.requireActor(actorId).sideQuestion)
    throw new Error(t("btw.readOnly"));
  if (coordinator.requireActor(actorId) !== coordinator.attendant || coordinator.attendant.callTarget)
    throw new Error(t("call.onlyAttendant"));
  const request = typeof message === "string" ? message.trim() : "";
  if (!request) throw new Error(t("core.describeTask"));
  if (coordinator.switching) throw new Error(t("core.waitSwitch"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeRun"));
  const refusal = coordinator.refusal(coordinator.main.engine);
  if (refusal) throw new Error(refusal);
  const id = randomUUID();
  const willQueue = !!coordinator.main.busy || coordinator.queuedMessages.length > 0;
  coordinator.attendant!.forwardedQuestionCount = (coordinator.attendant!.forwardedQuestionCount ?? 0) + 1;
  handoff(coordinator, id, "queued", { title: request, target: "principal" });
  const settleRejectedRequest = (error?: unknown) =>
    settleAsk(coordinator, { id, state: "failed", outcome: error ? errorMessage(error) : coordinator.notice });
  coordinator
    .submitMessage(`${t("call.request")}\n${request}`, { questionId: id })
    .then((accepted) => {
      if (!accepted) settleRejectedRequest();
    }, settleRejectedRequest);
  return {
    state: willQueue ? "queued behind what the main session is doing" : "started",
    note: "You will be told when the main session finishes it. Do not wait. If the caller signed off, call end_call now. Briefly confirm the handoff in your reply.",
  };
}

export function askDelegate(
  coordinator: VoiceHandoffsContext,
  actorId: string,
  message: string,
): { state: string; note: string } {
  const attendant = coordinator.requireActor(actorId);
  if (attendant !== coordinator.attendant || !attendant.callTarget)
    throw new Error(t("call.onlyAttendant"));
  const request = typeof message === "string" ? message.trim() : "";
  if (!request) throw new Error(t("core.describeTask"));
  const target = coordinator.actors.get(attendant.callTarget);
  coordinator.message(
    coordinator.main.id,
    attendant.callTarget,
    `${t("call.request")}\n${request}`,
    "user",
  );
  const id = randomUUID();
  (target!.pendingCallQuestionIds ??= []).push(id);
  attendant.forwardedQuestionCount = (attendant.forwardedQuestionCount ?? 0) + 1;
  handoff(coordinator, id, "queued", { title: request, target: attendant.callTarget });
  return {
    state: "queued for the delegate's next turn",
    note: "You will be told what it answers. Do not wait. If the caller signed off, call end_call now. Briefly confirm the handoff in your reply.",
  };
}
