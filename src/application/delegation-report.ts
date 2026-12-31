import { queueTaskReport, reportPreview } from "./task-reports";
import { t } from "../i18n/core";
import { agentLabel, agentName } from "../domain/agent-identity";
import type { Task } from "../domain/types";
import { terminalStates } from "../domain/types";
import { type DelegationContext, callOf } from "./delegation";

export function report(coordinator: DelegationContext, task: Task): void {
  const call = callOf(coordinator, task);
  const outcome = taskOutcome(coordinator, task, !call);
  if (call) {
    reportToCall(coordinator, task, { call, outcome });
    return;
  }
  if (
    coordinator.attendant?.callTarget === task.id &&
    coordinator.attendant.state !== "cancelling"
  )
    coordinator.tellCall(
      `${agentName(task)} ended its task and takes no more requests.\n${outcome}`,
    );
  queueTaskReport(coordinator.main, task, outcome);
  coordinator.closeSegment(coordinator.main);
  coordinator.logAuthored(
    coordinator.main,
    task.error
      ? describeTaskOutcome(task)
      : task.result || t(`state.${task.state}`),
    coordinator.taskIdentity(task),
  );
}

interface CallReport {
  call: string;
  outcome: string;
}

function reportToCall(coordinator: DelegationContext, task: Task, { call, outcome }: CallReport) {
  if (call !== coordinator.attendant?.id) return;
  if (task.parentId !== call) {
    reportToCallDelegate(coordinator, task, outcome);
    return;
  }
  if (!coordinator.handoff(task.id, task.state)) return;
  coordinator.handoffs.delete(task.id);
  if (coordinator.attendant.state !== "cancelling") {
    coordinator.callTaskNotices.set(task.id, outcome);
    coordinator.tellCall(outcome);
  }
}

function reportToCallDelegate(coordinator: DelegationContext, task: Task, outcome: string) {
  if (coordinator.attendant!.state === "cancelling") return;
  const parent = coordinator.actors.get(task.parentId);
  if (!parent?.task || !isStillListening(parent.task)) return;
  if (coordinator.callTaskNotices.get(task.id) === outcome) return;
  coordinator.callTaskNotices.set(task.id, outcome);
  parent.inbox.push(outcome);
}

const isStillListening = (task: Task) =>
  task.state !== "cancelling" && !terminalStates.includes(task.state);

function describeTaskOutcome(task: Task, preview = false): string {
  const report = preview && task.result ? reportPreview(task.result) : task.result;
  return [t(`state.${task.state}`), task.error, report]
    .filter(Boolean)
    .join("\n");
}

function taskOutcome(coordinator: DelegationContext, task: Task, preview: boolean): string {
  const next =
    task.escalatedTo &&
    coordinator.tasks.find((candidate) => candidate.id === task.escalatedTo);
  return coordinator.inboxMessage(
    coordinator.taskIdentity(task),
    `${describeTaskOutcome(task, preview)}${next ? `\n${t("core.escalated", { name: agentLabel(next), id: next.id, tier: next.tier ?? "" })}` : ""}`.trim(),
  );
}
