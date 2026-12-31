import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import type { GoalTurnsContext } from "./goal-turns";
import { rememberSentAttachments } from "./sent-attachments";
import { type QueuedMessage } from "../domain/types";
import { send } from "./principal-turns";

export function saveQueue(coordinator: GoalTurnsContext): void {
  coordinator.store.setPreference(
    `queue:${coordinator.conversation.id}`,
    JSON.stringify(coordinator.queuedMessages),
  );
  coordinator.notify();
}

export function removeQueuedMessage(
  coordinator: GoalTurnsContext,
  messageId: string,
): QueuedMessage | undefined {
  const message = dequeue(coordinator, messageId);
  if (message?.questionId)
    coordinator.settleAsk(message.questionId, "cancelled");
  return message;
}

function dequeue(
  coordinator: GoalTurnsContext,
  messageId: string,
): QueuedMessage | undefined {
  const message = coordinator.queuedMessages.find(
    (queuedMessage) => queuedMessage.id === messageId,
  );
  coordinator.queuedMessages = coordinator.queuedMessages.filter(
    (queuedMessage) => queuedMessage.id !== messageId,
  );
  saveQueue(coordinator);
  return message;
}

export function takeQueuedMessageForDelivery(
  coordinator: GoalTurnsContext,
  message: QueuedMessage,
) {
  dequeue(coordinator, message.id);
  rememberSentAttachments(
    coordinator.store,
    coordinator.conversation.id,
    message.attachments,
  );
}

export async function submitMessage(
  coordinator: GoalTurnsContext,
  text: string,
  editable?: Pick<QueuedMessage, "draft" | "attachments" | "questionId">,
): Promise<boolean> {
  if (coordinator.closing || coordinator.switching)
    throw new Error(t("core.waitSwitch"));
  if (coordinator.main.busy || coordinator.queuedMessages.length) {
    coordinator.queuedMessages.push({ id: randomUUID(), text, ...editable });
    saveQueue(coordinator);
    if (!coordinator.main.busy && coordinator.main.state !== "unknown")
      await resumeQueue(coordinator);
    return true;
  }
  rememberSentAttachments(
    coordinator.store,
    coordinator.conversation.id,
    editable?.attachments,
  );
  return send(coordinator, text, editable);
}

export async function sendNow(
  coordinator: GoalTurnsContext,
  messageId: string,
): Promise<void> {
  const prioritizedMessage = coordinator.queuedMessages.find(
    (message) => message.id === messageId,
  );
  if (!prioritizedMessage) throw new Error(t("core.alreadySent"));
  coordinator.queuedMessages = [
    prioritizedMessage,
    ...coordinator.queuedMessages.filter((message) => message.id !== messageId),
  ];
  saveQueue(coordinator);
  if (coordinator.main.busy) await coordinator.stopMain();
  await resumeQueue(coordinator);
}

export async function resumeQueue(
  coordinator: GoalTurnsContext,
): Promise<void> {
  if (coordinator.main.busy || coordinator.closing || coordinator.switching)
    return;
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeQueue"));
  coordinator.queuePaused = false;
  const nextMessage = coordinator.queuedMessages[0];
  if (!nextMessage) return;
  takeQueuedMessageForDelivery(coordinator, nextMessage);
  const recordedBefore = coordinator.lastRecordedPromptId;
  if (
    !(await send(coordinator, nextMessage.text, nextMessage)) &&
    coordinator.main.state !== "unknown"
  ) {
    const wasRecorded = coordinator.lastRecordedPromptId !== recordedBefore;
    returnToPausedQueue(coordinator, {
      ...nextMessage,
      ...(wasRecorded
        ? { displayedMessageId: coordinator.lastRecordedPromptId }
        : {}),
    });
  }
}

export function returnToPausedQueue(
  coordinator: GoalTurnsContext,
  message: QueuedMessage,
): void {
  const alreadyReportedToAttendant =
    !!message.questionId &&
    !!coordinator.attendant &&
    !coordinator.handoffs.has(message.questionId);
  if (!alreadyReportedToAttendant) coordinator.queuedMessages.unshift(message);
  coordinator.queuePaused = true;
  saveQueue(coordinator);
}
