import { terminalStates, type Task } from "../domain/types";
import { t } from "../i18n/core";

export const maximumWritePaths = 64;
const pathLimit = 512;

function validPath(path: string) {
  return (
    typeof path === "string" &&
    path.length <= pathLimit &&
    !/[\x00-\x1f\\:*?]/.test(path) &&
    path
      .split("/")
      .every((part) => part && part !== "." && part !== ".." && part !== ".git")
  );
}

function overlaps(path: string, other: string) {
  return (
    path === other ||
    path.startsWith(other + "/") ||
    other.startsWith(path + "/")
  );
}

export function reserveEditScope(
  tasks: readonly Task[],
  request: Pick<
    Task,
    | "rootId"
    | "group"
    | "writePaths"
    | "editing"
    | "retryOf"
    | "escalatedFrom"
    | "sshDirectory"
  >,
) {
  const { writePaths } = request;
  if (writePaths === undefined) return;
  if (
    !request.editing ||
    request.sshDirectory ||
    !Array.isArray(writePaths) ||
    writePaths.length > maximumWritePaths ||
    !writePaths.every(validPath)
  )
    throw new Error(t("mcp.invalidToolInput"));
  for (const task of tasks) {
    if (
      task.rootId !== request.rootId ||
      !task.writePaths?.length ||
      task.discarded ||
      task.escalatedTo
    )
      continue;
    if (task.group && task.group === request.group) continue;
    const isPending =
      task.state === "completed" &&
      task.changeSet?.patch &&
      (task.changeSet.status === "pending" ||
        task.changeSet.status === "conflict");
    if (terminalStates.includes(task.state) && !isPending) continue;
    if (
      isPending &&
      (request.retryOf === task.id || request.escalatedFrom === task.id)
    )
      continue;
    const path = writePaths.find((path) =>
      task.writePaths!.some((other) => overlaps(path, other)),
    );
    if (path) throw new Error(t("core.editOverlap", { path, task: task.id }));
  }
  return [...new Set(writePaths)];
}
