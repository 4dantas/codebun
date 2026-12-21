import { randomUUID } from "node:crypto";
import { randomPhrasing, t } from "../i18n/core";
import type { Actor } from "./actor";
import { agentName } from "../domain/agent-identity";
import { authenticationError } from "./authentication";
import { terminalStates, type EngineId, type EventData } from "../domain/types";
import type { VoiceHandoffsContext } from "./voice-handoffs";

export function lastRow(coordinator: VoiceHandoffsContext): number {
  return coordinator.store.messages(coordinator.conversation.id, 1)[0]?.id || 0;
}

export function assistantReplies(
  coordinator: VoiceHandoffsContext,
  actor: Actor,
  after: number,
): string[] {
  return coordinator.store
    .assistantTextsAfter(coordinator.conversation.id, actor.id, after)
    .map((text) => text.trim())
    .filter(Boolean);
}

export async function openCall(
  coordinator: VoiceHandoffsContext,
  agent: { engine: EngineId; model?: string; effort?: string },
  sideQuestion = false,
  target?: string,
): Promise<Actor> {
  if (coordinator.attendant)
    throw new Error(
      t(coordinator.attendant.sideQuestion ? "btw.inProgress" : "voice.onCall"),
    );
  if (coordinator.closing) throw new Error(t("core.closing"));
  const refusal = coordinator.refusal(agent.engine);
  if (refusal) throw new Error(refusal);
  const targetTask =
    target === undefined
      ? undefined
      : coordinator.tasks.find((task) => task.id === target);
  if (target !== undefined && !targetTask) throw new Error(t("core.taskNotFound"));
  if (targetTask && terminalStates.includes(targetTask.state))
    throw new Error(t("core.taskClosed"));
  const actor = createCallActor(coordinator, agent.engine, sideQuestion, targetTask?.id);
  coordinator.attendant = actor;
  coordinator.actors.set(actor.id, actor);
  try {
    await coordinator.open(actor, "plan", agent.model, undefined, {
      effort: agent.effort,
    });
    if (coordinator.attendant !== actor) throw new Error(t("call.ended"));
  } catch (error) {
    endCall(coordinator, actor);
    await actor.session?.close().catch(() => {});
    coordinator.actors.delete(actor.id);
    if (coordinator.attendant === actor) coordinator.attendant = undefined;
    const loginError = authenticationError(error, agent.engine, coordinator.engineProfile(agent.engine).name);
    if (loginError) coordinator.requestLogin(agent.engine);
    throw loginError || error;
  }
  actor.state = "idle";
  coordinator.notify();
  return actor;
}

function createCallActor(
  coordinator: VoiceHandoffsContext,
  engine: EngineId,
  sideQuestion: boolean,
  targetTaskId?: string,
): Actor {
  const actor: Actor = {
    callTarget: targetTaskId,
    id: `call:${randomUUID()}`,
    name: t("core.attendantName"),
    engine,
    generation: coordinator.conversation.generation,
    depth: 0,
    text: "",
    inbox: [],
    state: "starting",
    sideQuestion,
    callStartedAt: sideQuestion ? undefined : new Date().toISOString(),
  };
  if (!sideQuestion)
    coordinator.store.event(coordinator.conversation.id, actor.id, "call", {
      version: 2,
      phase: "started",
      engine: actor.engine,
      projectId: coordinator.conversation.workspace.activeRootId,
      startedAt: actor.callStartedAt!,
    });
  return actor;
}

export function callPending(coordinator: VoiceHandoffsContext): boolean {
  return !!coordinator.attendant?.inbox.length;
}

export function requestCallEnd(coordinator: VoiceHandoffsContext, actorId: string) {
  const actor = coordinator.requireActor(actorId);
  if (actor !== coordinator.attendant || actor.sideQuestion)
    throw new Error(t("call.onlyAttendant"));
  if (!actor.spokenTurn || actor.state !== "running")
    throw new Error(t("control.unknownOperation"));
  actor.spokenTurn.shouldEndCall = true;
  return { endingAfterReply: true };
}

export async function callTurn(
  coordinator: VoiceHandoffsContext,
  heard: string,
): Promise<{ answer: string; shouldEndCall: boolean }> {
  const actor = coordinator.attendant;
  if (!actor?.session) throw new Error(t("call.ended"));
  if (actor.busy) throw new Error(t("core.agentBusy"));
  const turn = (async () => {
    try {
      if (actor.session?.isExecutionCurrent?.() === false) {
        const { model, effort } = actor.metrics ?? {};
        await actor.session.close();
        if (coordinator.attendant !== actor) throw new Error(t("call.ended"));
        await coordinator.open(actor, "plan", model, undefined, { effort });
      }
      coordinator.resetTurn(actor);
      actor.state = "running";
      return await answerCall(coordinator, actor, heard);
    } finally {
      actor.spokenTurn = undefined;
      actor.busy = undefined;
      if (coordinator.attendant === actor) {
        await coordinator.flush();
        coordinator.closeSegment(actor);
        if (actor.state !== "cancelling") actor.state = "idle";
        coordinator.activity.delete(actor.id);
        coordinator.endNativeAgents(actor);
        coordinator.notify();
      }
    }
  })();
  actor.busy = turn.then(() => {}, () => {});
  return turn;
}

async function answerCall(coordinator: VoiceHandoffsContext, actor: Actor, heard: string) {
  if (heard) coordinator.log(actor, heard, "user");
  const beforeTurn = {
    row: lastRow(coordinator),
    forwardedQuestions: actor.forwardedQuestionCount ?? 0,
  };
  if (actor.sideQuestion) await coordinator.flush();
  else if (heard.trim()) actor.spokenTurn = { shouldEndCall: false };
  const prompt = [
    actor.sideQuestion ? coordinator.context(actor) : "",
    actor.inbox.splice(0).join("\n"),
    heard || "(The person said nothing new: tell them what arrived above, in one sentence.)",
  ].filter(Boolean).join("\n\n");
  const turn = await coordinator.runActorTurn(actor, prompt);
  if (coordinator.attendant !== actor || actor.state === "cancelling")
    return { answer: "", shouldEndCall: false };
  await coordinator.flush();
  if (turn.status === "cancelled") return { answer: "", shouldEndCall: false };
  return {
    answer: recordCallAnswer(coordinator, actor, beforeTurn, turn.text),
    shouldEndCall: actor.spokenTurn?.shouldEndCall ?? false,
  };
}

function recordCallAnswer(
  coordinator: VoiceHandoffsContext,
  actor: Actor,
  beforeTurn: { row: number; forwardedQuestions: number },
  replyText: string,
): string {
  const replies = assistantReplies(coordinator, actor, beforeTurn.row);
  if (!replies.length && replyText.trim()) {
    coordinator.store.addMessage(
      coordinator.conversation.id,
      actor.id,
      "assistant",
      replyText.trim(),
      actor.engine,
      coordinator.identity(actor),
    );
    replies.push(replyText.trim());
  }
  if ((actor.forwardedQuestionCount ?? 0) === beforeTurn.forwardedQuestions)
    return replies.at(-1) ?? "";
  return (
    assistantReplies(coordinator, actor, Math.max(beforeTurn.row, lastHandoffRow(coordinator))).at(-1) ??
    (actor.spokenTurn?.shouldEndCall ? "" : handOffPhrasing(coordinator, actor))
  );
}

function lastHandoffRow(coordinator: VoiceHandoffsContext): number {
  return Math.max(0, ...[...coordinator.handoffs.values()].map((handoff) => handoff.row));
}

function handOffPhrasing(coordinator: VoiceHandoffsContext, actor: Actor): string {
  const targetTask = coordinator.tasks.find((task) => task.id === actor.callTarget);
  return targetTask
    ? randomPhrasing("call.handedOffTask", { name: agentName(targetTask) })
    : randomPhrasing("call.handedOff");
}

export async function interruptCall(coordinator: VoiceHandoffsContext): Promise<void> {
  const actor = coordinator.attendant;
  if (!actor?.busy) return;
  await actor.session?.interrupt();
  await actor.busy;
}

export async function closeCall(coordinator: VoiceHandoffsContext): Promise<void> {
  const actor = coordinator.attendant;
  if (!actor) return;
  actor.state = "cancelling";
  const deadline = Date.now() + 3000;
  let closingSession: Promise<void> | undefined;
  const closeAttendant = () => (closingSession ??= actor.session?.close());
  try {
    const lookups = coordinator.tasks.filter(
      (task) =>
        coordinator.callOf(task) === actor.id && !terminalStates.includes(task.state),
    );
    const interruptLookups = Promise.allSettled(
      lookups.map((task) => coordinator.interruptTask(task.id)),
    );
    if (actor.busy && !(await settleBeforeCallDeadline(actor.session?.interrupt(), deadline)))
      await settleBeforeCallDeadline(closeAttendant(), deadline);
    await settleBeforeCallDeadline(interruptLookups, deadline);
    await settleBeforeCallDeadline(actor.busy, deadline);
  } finally {
    endCall(coordinator, actor);
    await settleBeforeCallDeadline(closeAttendant(), deadline);
    if (coordinator.attendant === actor) {
      coordinator.attendant = undefined;
      coordinator.handoffs.clear();
      coordinator.callTaskNotices.clear();
    }
    coordinator.actors.delete(actor.id);
    coordinator.activity.delete(actor.id);
    coordinator.endToolActivities(actor);
    coordinator.endNativeAgents(actor, true);
    coordinator.notify();
  }
}

async function settleBeforeCallDeadline(
  work: Promise<unknown> | undefined,
  deadline: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(work).then(
        () => true,
        () => false,
      ),
      new Promise<false>((done) => {
        timer = setTimeout(
          () => done(false),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function endCall(coordinator: VoiceHandoffsContext, actor: Actor): void {
  if (!actor.callStartedAt) return;
  coordinator.store.event(coordinator.conversation.id, actor.id, "call", {
    version: 2,
    phase: "ended",
    engine: actor.engine,
    projectId:
      actor.metrics?.projectId ?? coordinator.conversation.workspace.activeRootId,
    startedAt: actor.callStartedAt,
    completedAt: new Date().toISOString(),
  });
  actor.callStartedAt = undefined;
}

export function recordDictation(
  coordinator: VoiceHandoffsContext,
  dictation: Omit<EventData["dictation"], "version">,
): void {
  coordinator.store.event(coordinator.conversation.id, coordinator.main.id, "dictation", {
    version: 2,
    ...dictation,
  });
}
