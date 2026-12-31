import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { terminalStates } from "../domain/types";
import { type DelegationContext, requireActor } from "./delegation";

export interface AgentMessage {
  from: string;
  to: string;
  text: string;
  origin?: "agent" | "user";
}

export function message(
  coordinator: DelegationContext,
  { from, to, text, origin = "agent" }: AgentMessage,
): { queued: boolean } {
  const sender = requireActor(coordinator, from);
  if (sender.sideQuestion) throw new Error(t("btw.readOnly"));
  if (origin === "user" && sender !== coordinator.main)
    throw new Error(t("core.userMessageOnlyPrincipal"));
  const target = requireRecipient(coordinator, to);
  if (origin === "user") {
    target.inbox.push(`[${t("core.userName")}]\n${JSON.stringify(text)}`);
    coordinator.closeSegment(target);
    coordinator.store.addMessage(
      coordinator.conversation.id,
      target.id,
      { role: "user", content: text },
    );
    coordinator.notify();
    return { queued: true };
  }
  const author = coordinator.identity(sender);
  target.inbox.push(coordinator.inboxMessage(author, text));
  coordinator.closeSegment(target);
  coordinator.logAuthored(target, text, author);
  return { queued: true };
}

function requireRecipient(coordinator: DelegationContext, targetId: string): Actor {
  const target =
    targetId === "principal"
      ? coordinator.main
      : coordinator.actors.get(targetId);
  if (!target) throw new Error(missingRecipientReason(coordinator, targetId));
  if (target.task?.sshDirectory) throw new Error(t("core.taskClosed"));
  if (target.task?.state === "cancelling")
    throw new Error(t("state.cancelling"));
  if (target.task && terminalStates.includes(target.task.state))
    throw new Error(t("core.taskClosed"));
  return target;
}

function missingRecipientReason(coordinator: DelegationContext, targetId: string) {
  const isQueued = coordinator.tasks.some(
    (task) => task.id === targetId && task.state === "queued",
  );
  return isQueued ? `${t("state.queued")}. ${t("core.waitTaskStart")}` : t("core.agentNotFound");
}
