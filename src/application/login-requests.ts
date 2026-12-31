import type { LoginConnection } from "../domain/authentication";
import type { EngineId, Task } from "../domain/types";
import { t } from "../i18n/core";
import type { Coordinator } from "./coordinator";

export function requestLogin(coordinator: Coordinator, engine: EngineId, connection?: LoginConnection) {
  const existing = coordinator.loginRequests.find((request) => request.engine === engine);
  if (existing) {
    if (connection) existing.connection = connection;
  } else
    coordinator.loginRequests.push({
      engine,
      message: t("core.loginRequest", { engine }),
      connection,
    });
  coordinator.notify();
}

export function dismissLogin(coordinator: Coordinator, engine: EngineId) {
  coordinator.loginRequests = coordinator.loginRequests.filter((request) => request.engine !== engine);
  coordinator.notify();
}

export async function completeLogin(
  coordinator: Coordinator,
  engine: EngineId,
): Promise<LoginConnection | undefined> {
  const request = coordinator.loginRequests.find(
    (request) => request.engine === engine,
  );
  const isBlocked = (task: Task) =>
    task.engine === engine &&
    task.awaitingAuthentication &&
    !task.dispatched;
  await Promise.all(coordinator.tasks.filter(isBlocked).map((task) => coordinator.actors.get(task.id)?.busy));
  coordinator.dismissLogin(engine);
  for (const task of coordinator.tasks.filter(isBlocked)) {
    task.awaitingAuthentication = false;
    task.error = undefined;
    task.state = "queued";
    coordinator.actors.delete(task.id);
    coordinator.saveTask(task);
  }
  void coordinator.startQueuedTasks();
  return request?.connection;
}
