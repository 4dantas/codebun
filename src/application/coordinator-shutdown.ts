import { pauseGoalAndCancelChecks } from "./goal-verification";
import { settledStates } from "../domain/types";
import type { Actor } from "./actor";
import type { Coordinator } from "./coordinator";
import { withTimeout } from "./timeout";

export async function shutdown(coordinator: Coordinator, actorTimeoutMs: number) {
  if (coordinator.closing) return;
  coordinator.closing = true;
  coordinator.integrationCancellation.abort();
  coordinator.disposeExecution?.();
  pauseGoalForShutdown(coordinator);
  await coordinator.closeCall();
  for (const permission of [...coordinator.permissions]) coordinator.answer(permission.id, { allow: false });
  await Promise.allSettled(
    [...coordinator.actors.values()].map((actor) => closeActor(coordinator, actor, actorTimeoutMs)),
  );
  while (coordinator.switching) await new Promise((resolve) => setTimeout(resolve, 50));
  await Promise.allSettled(coordinator.applying);
  await coordinator.flush();
  markUnfinishedTasks(coordinator);
  coordinator.store.release(coordinator.conversation.id);
  coordinator.store.close();
}

function pauseGoalForShutdown(coordinator: Coordinator) {
  const { goal } = coordinator.conversation;
  if (!goal) return;
  coordinator.conversation.goal = pauseGoalAndCancelChecks(goal);
  coordinator.store.saveConversation(coordinator.conversation);
}

function closeActor(coordinator: Coordinator, actor: Actor, timeoutMs: number) {
  const close = async () => {
    if (actor.busy && actor.session)
      await actor.session.interrupt().catch(() => {});
    await actor.session?.close();
    await actor.busy;
  };
  return withTimeout(close(), timeoutMs).finally(() => {
    coordinator.endToolActivities(actor);
    coordinator.endNativeAgents(actor, true);
  });
}

function markUnfinishedTasks(coordinator: Coordinator) {
  for (const task of coordinator.tasks.filter(
    (task) =>
      !settledStates.includes(task.state) &&
      !(task.awaitingAuthentication && !task.dispatched),
  )) {
    task.state = "unknown";
    coordinator.saveTask(task);
  }
}
