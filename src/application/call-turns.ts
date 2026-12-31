import { randomPhrasing, t } from "../i18n/core";
import type { Actor } from "./actor";
import { agentName } from "../domain/agent-identity";
import type { VoiceHandoffsContext } from "./voice-handoffs";
import { lastRow, assistantReplies } from "./call-session";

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
        await coordinator.open(actor, "plan", { model, settings: { effort } });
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
      { role: "assistant", content: replyText.trim(), engine: actor.engine, sender: coordinator.identity(actor) },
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
