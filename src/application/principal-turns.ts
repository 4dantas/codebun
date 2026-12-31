import { indexMentions, withoutMentions, type SentPrompt } from "../domain/message-mentions";
import { randomUUID } from "node:crypto";
import { t, variants } from "../i18n/core";
import type { Actor } from "./actor";
import type { GoalTurnsContext } from "./goal-turns";
import { errorMessage, OutcomeUnknownError, type QueuedMessage } from "../domain/types";
import { screenToolsChanged, screenPrompt, screenMentions } from "./screen-prompts";
import { hasChangedWorkspaceRoots } from "./principal-session";
import { submitMessage, saveQueue, resumeQueue, returnToPausedQueue } from "./principal-queue";
import { pauseAndSaveGoal, beginGoal } from "./principal-goal";
import { type PrincipalBatch, runPrincipalTurns } from "./principal-run";

export { removeQueuedMessage, submitMessage, sendNow, resumeQueue } from "./principal-queue";

function canSteer(coordinator: GoalTurnsContext, actor: Actor) {
  if (!actor.busy || actor.state !== "running") return false;
  if (screenToolsChanged(coordinator) || hasChangedWorkspaceRoots(coordinator, actor)) return false;
  return !coordinator.closing && !coordinator.switching;
}

export async function steer(
  coordinator: GoalTurnsContext,
  text: string,
): Promise<boolean> {
  const actor = coordinator.main;
  const session = actor.session;
  if (!(session?.steer && canSteer(coordinator, actor)))
    return submitMessage(coordinator, text);
  const delivered = session.steer(screenPrompt(coordinator, text, screenMentions(text)));
  coordinator.closeSegment(actor);
  const displayedMessageId = coordinator.store.addMessage(
    coordinator.conversation.id,
    actor.id,
    { role: "user", content: text, engine: actor.engine },
  );
  coordinator.notify();
  try {
    await delivered;
  } catch (error) {
    if (error instanceof OutcomeUnknownError) {
      coordinator.notice = errorMessage(error);
      coordinator.notify();
      return true;
    }
    coordinator.queuedMessages.unshift({
      id: randomUUID(),
      text,
      displayedMessageId,
    });
    saveQueue(coordinator);
    if (
      !coordinator.main.busy &&
      !coordinator.queuePaused &&
      coordinator.main.state !== "unknown"
    )
      await resumeQueue(coordinator);
  }
  return true;
}

export async function send(
  coordinator: GoalTurnsContext,
  text: string,
  options: Pick<QueuedMessage, "questionId" | "displayedMessageId" | "draft" | "attachments"> & { isNativeCommand?: boolean } = {},
): Promise<boolean> {
  const { isNativeCommand = false, questionId, displayedMessageId } = options;
  if (coordinator.restoring) throw new Error(t("core.processRunning"));
  if (coordinator.switching || coordinator.closing)
    throw new Error(t("core.waitSwitch"));
  if (coordinator.main.busy) throw new Error(t("core.agentBusy"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeRun"));
  const principal = coordinator.main;
  const refusal = coordinator.refusal(principal.engine);
  if (refusal) {
    await coordinator.closePrincipalSession(principal);
    pauseAndSaveGoal(coordinator, refusal);
    coordinator.notice = refusal;
    coordinator.log(principal, coordinator.notice);
    return false;
  }

  coordinator.queuePaused = false;
  if (!isNativeCommand && coordinator.planProposal)
    coordinator.planProposal = undefined;
  const sentPrompt = indexMentions(text, options.draft, options.attachments);
  if (coordinator.conversation.mode === "goal" && !isNativeCommand)
    beginGoal(coordinator, sentPrompt);
  const messageId = recordPrincipalPrompt(coordinator, principal, {
    prompt: sentPrompt,
    questionId,
    displayedMessageId,
  });
  coordinator.resetTurn(principal);
  principal.state = "starting";
  coordinator.notice = t("activity.connecting");
  coordinator.notify();

  const batch: PrincipalBatch = {
    prompt: text,
    screenMentions: screenMentions(isNativeCommand ? "" : options.draft ?? text, options.attachments),
    isNativeCommand,
    questionId,
    messageId,
    didReceiveTurnResult: false,
  };
  const run = runPrincipalTurns(coordinator, principal, batch);
  principal.busy = run;
  await run;
  if (batch.unansweredQueuedMessage && coordinator.main.state !== "unknown")
    returnToPausedQueue(coordinator, batch.unansweredQueuedMessage);
  return batch.didReceiveTurnResult;
}

function recordPrincipalPrompt(
  coordinator: GoalTurnsContext,
  principal: Actor,
  { prompt, questionId, displayedMessageId }: {
    prompt: SentPrompt;
    questionId: string | undefined;
    displayedMessageId: number | undefined;
  },
): number {
  const messageId =
    displayedMessageId ??
    coordinator.store.addMessage(
      coordinator.conversation.id,
      principal.id,
      { role: "user", content: prompt, engine: principal.engine },
    );
  coordinator.lastRecordedPromptId = messageId;
  if (
    variants("core.newConversation").includes(coordinator.conversation.title)
  ) {
    const text = withoutMentions(prompt);
    coordinator.conversation.title = (
      questionId ? text.slice(text.indexOf("\n") + 1) : text
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 70);
    coordinator.store.saveConversation(coordinator.conversation);
  }
  return messageId;
}
