import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { evaluateTaskOutcome } from "./delegation-routing";
import type { EngineId, Task } from "../domain/types";
import { errorMessage, terminalStates } from "../domain/types";
import { type DelegationContext, callOf, requireActor, manages } from "./delegation";
import { report } from "./delegation-report";
import { recordTaskError } from "./delegation-run";

export async function interruptTask(
  coordinator: DelegationContext,
  id: string,
): Promise<void> {
  const task = await findInterruptible(coordinator, id);
  if (task.state === "queued" || task.awaitingAuthentication) {
    cancelUnstartedTask(coordinator, task);
    return;
  }
  const actor = coordinator.actors.get(task.id);
  if (actor) actor.stopRequested = true;
  if (actor?.state === "starting") {
    actor.state = actor.task!.state = "cancelling";
    coordinator.saveTask(actor.task!);
    return;
  }
  if (!actor?.session) {
    cancelOrphanedTask(coordinator, task);
    return;
  }
  await interruptSession(coordinator, actor);
}

async function findInterruptible(coordinator: DelegationContext, id: string): Promise<Task> {
  const task = id
    ? coordinator.tasks.find(
        (candidate) => candidate.id === id || candidate.id.startsWith(id),
      )
    : undefined;
  if (!task) throw new Error(t("core.taskNotFound"));
  if (!task.awaitingAuthentication) return task;
  await coordinator.actors.get(task.id)?.busy;
  return coordinator.tasks.find((candidate) => candidate.id === task.id)!;
}

function cancelUnstartedTask(coordinator: DelegationContext, task: Task) {
  task.awaitingAuthentication = false;
  task.state = "cancelled";
  task.error = undefined;
  coordinator.actors.delete(task.id);
  coordinator.saveTask(task);
  evaluateTaskOutcome(coordinator, task);
  if (callOf(coordinator, task)) report(coordinator, task);
  if (!isLoginStillNeeded(coordinator, task.engine))
    coordinator.dismissLogin(task.engine);
}

function isLoginStillNeeded(coordinator: DelegationContext, engine: EngineId) {
  return (
    coordinator.tasks.some(
      (candidate) => candidate.engine === engine && candidate.awaitingAuthentication,
    ) ||
    coordinator.loginRequests.some(
      (request) => request.engine === engine && request.connection,
    )
  );
}

function cancelOrphanedTask(coordinator: DelegationContext, task: Task) {
  if (task.state === "starting") throw new Error(t("core.waitTaskStart"));
  if (task.state !== "unknown") return;
  task.state = "cancelled";
  coordinator.saveTask(task);
}

async function interruptSession(coordinator: DelegationContext, actor: Actor) {
  const live = actor.task!;
  if (terminalStates.includes(live.state)) return;
  coordinator.denyPending(actor);
  live.state = "cancelling";
  coordinator.saveTask(live);
  try {
    await actor.session!.interrupt();
    await actor.busy;
  } catch (error) {
    live.state = "unknown";
    live.error = errorMessage(error);
    recordTaskError(coordinator, actor.id, live);
    coordinator.saveTask(live);
    throw error;
  }
}

export async function waitTask(
  coordinator: DelegationContext,
  actorId: string,
  id: string,
  timeoutMs = 10000,
): Promise<Task> {
  requireActor(coordinator, actorId);
  if (!manages(coordinator, actorId, id))
    throw new Error(t("core.waitOwnOnly"));
  const end = Date.now() + Math.min(Math.max(timeoutMs, 0), 10000);
  while (true) {
    const task = latestAttempt(coordinator, id);
    const isTerminal = terminalStates.includes(task.state);
    if (isTerminal && !coordinator.actors.get(task.id)?.busy) {
      forgetCallNotice(coordinator, actorId, task.id);
      return task;
    }
    if (Date.now() >= end)
      return isTerminal ? { ...task, state: "running" as const } : task;
    await nextChange(coordinator, end);
  }
}

function latestAttempt(coordinator: DelegationContext, id: string): Task {
  let task = coordinator.tasks.find((candidate) => candidate.id === id);
  while (task?.escalatedTo && terminalStates.includes(task.state))
    task = coordinator.tasks.find(
      (candidate) => candidate.id === task!.escalatedTo,
    );
  if (!task) throw new Error(t("core.taskNotFound"));
  return task;
}

function forgetCallNotice(coordinator: DelegationContext, actorId: string, taskId: string) {
  if (coordinator.attendant?.id !== actorId) return;
  const notice = coordinator.callTaskNotices.get(taskId);
  const index =
    notice === undefined ? -1 : coordinator.attendant.inbox.indexOf(notice);
  if (index >= 0) coordinator.attendant.inbox.splice(index, 1);
  coordinator.callTaskNotices.delete(taskId);
}

function nextChange(coordinator: DelegationContext, end: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      coordinator.off("change", done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(300, end - Date.now()));
    coordinator.once("change", done);
  });
}
