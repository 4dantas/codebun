import { summarizeReports, sharedReportContext } from "./task-reports";
import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { agentLabel, agentName } from "../domain/agent-identity";
import type { Message, Task } from "../domain/types";
import { type SessionOpeningContext, type ContextRange } from "./session-opening";

const privateRoles = new Set(["reasoning", "activity"]);

export type ContextOptions = boolean | { pendingReports?: ReadonlyMap<string, string> };

const handoffLimits = { goal: 8000, plan: 8000, task: 3000, tasks: 12000, messages: 24000 };

const callLimits = { goal: 1000, plan: 1500, task: 300, tasks: 3000, messages: 6000 };

export function conversationContext(
  coordinator: SessionOpeningContext,
  actor: Actor,
  { after = 0, exclude, options = false }: ContextRange = {},
): string {
  const limits = options === true ? callLimits : handoffLimits;
  if (actor.task) return delegateConversationContext(coordinator, actor, { task: actor.task, after, exclude });
  const pending = typeof options === "object" ? options.pendingReports : undefined;
  const messages = coordinator.store
    .messages(coordinator.conversation.id, 200, { excludeCalls: true })
    .filter(message => canShareMessage(message, after, exclude));
  const reports = summarizeReports(coordinator.tasks, messages, limits, pending);
  const firstUserMessage = coordinator.store.firstUserMessage(coordinator.conversation.id);
  const initial = after
    ? ""
    : `\nInitial user goal: ${firstUserMessage?.slice(0, limits.goal) || "Not yet specified"}`;
  return `CODEBUN HANDOFF\nWorkspace: ${coordinator.conversation.workspace.name}${initial}\nPlan:\n${coordinator.plan.slice(0, limits.plan)}\nTasks:\n${reports.text}\nRecent context (full history is available through search_history/get_context):\n${reports.recent
    .map((message) => formatContextMessage(coordinator, message))
    .join("\n")
    .slice(-limits.messages)}\nEND HANDOFF`;
}

function formatContextMessage(coordinator: SessionOpeningContext, message: Message): string {
  const task = coordinator.tasks.find((task) => task.id === message.actorId);
  const sender =
    message.sender ??
    (message.role === "assistant" && message.engine
      ? {
          id: message.actorId,
          name: task
            ? agentName(task)
            : message.actorId.startsWith("principal:")
              ? t("core.principalName")
              : undefined,
          engine: message.engine,
        }
      : undefined);
  return `[${message.id} ${message.role}${sender ? ` ${agentLabel(sender)}` : ""}] ${message.text}`;
}

function canShareMessage(message: Message, after: number, exclude?: number): boolean {
  return message.id > after && message.id !== exclude && !privateRoles.has(message.role);
}

function delegateConversationContext(
  coordinator: SessionOpeningContext,
  actor: Actor,
  { task, after, exclude }: { task: Task; after: number; exclude?: number },
): string {
  const ownMessages = coordinator.store
    .messages(coordinator.conversation.id, 400, { actorId: actor.id })
    .filter(
      (message) => canShareMessage(message, after, exclude) &&
        !(message.role === "user" && message.text === task.prompt),
    );
  const children = summarizeReports(
    coordinator.tasks.filter(child => child.parentId === actor.id),
    ownMessages,
    handoffLimits,
  );
  return `CODEBUN TASK CONTEXT\nTask ${agentLabel(task)} (id=${task.id})\n${task.prompt}${sharedReportContext(task, coordinator.tasks)}\nWorkspace roots: ${coordinator.conversation.workspace.folders.map((folder) => `${folder.id} ${folder.name}: ${folder.path}`).join("; ")}\nOwn messages:\n${children.recent
    .map((message) => formatContextMessage(coordinator, message))
    .join("\n")
    .slice(-handoffLimits.messages)}\nChildren: ${children.text}`;
}
