import { isToolFailed, parseStep } from "../domain/tool-step";
import { t, type CoreKey } from "../i18n/core";
import type { Message, ToolKind, ToolStep } from "../domain/types";

const verbs: Partial<Record<ToolKind, readonly [running: CoreKey, completed: CoreKey]>> = {
  read: ["verb.read.now", "verb.read.done"],
  search: ["verb.search.now", "verb.search.done"],
  list: ["verb.list.now", "verb.list.done"],
  run: ["verb.run.now", "verb.run.done"],
  edit: ["verb.edit.now", "verb.edit.done"],
  write: ["verb.write.now", "verb.write.done"],
  web: ["verb.web.now", "verb.web.done"],
  delegate: ["verb.delegate.now", "verb.delegate.done"],
};

export type StepStatus = "running" | "done" | "failed" | "cancelled";

export function stepStatus(state: string): StepStatus {
  if (/^(completed?|success|succeeded|done)$/i.test(state)) return "done";
  if (isToolFailed(state)) return "failed";
  if (/^(cancell?ed|interrupted|aborted)$/i.test(state)) return "cancelled";
  return "running";
}

export function stepLabel(step: ToolStep, status = stepStatus(step.state)) {
  if (status === "failed" || status === "cancelled")
    return `${t(status === "failed" ? "state.failed" : "state.cancelled")} · ${step.target || step.title}`;
  if (step.progress) {
    const verb = status === "running" ? step.progress : step.title;
    return step.target ? `${verb} ${step.target}` : verb;
  }
  const actionVerbs = step.kind && verbs[step.kind];
  if (actionVerbs)
    return `${t(actionVerbs[status === "running" ? 0 : 1])} ${step.target || step.title}`;
  return step.target ? `${step.title} · ${step.target}` : step.title;
}

export function currentActivity(messages: readonly Message[], state: string) {
  if (state === "starting") return t("activity.connecting");
  if (state === "cancelling") return t("state.cancelling");
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user") break;
    if (message.sender && message.sender.id !== message.actorId) continue;
    const activity = messageActivity(message);
    if (activity) return activity;
  }
  return t("state.running");
}

function messageActivity(message: Message): string | undefined {
  if (message.role === "reasoning") return t("activity.thinking");
  if (message.role === "assistant") return t("activity.writing");
  if (message.role !== "activity") return;
  const step = parseStep(message.text);
  return stepStatus(step.state) === "running" ? stepLabel(step) : t("state.running");
}
