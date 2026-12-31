import { terminalStates, type Task } from "../domain/types";
import { t } from "../i18n/core";

export const maximumWritePaths = 64;
const pathLimit = 512;

function validPath(path: string) {
  if (typeof path !== "string" || path.length > pathLimit) return false;
  return !/[\x00-\x1f\\:*?]/.test(path) && path.split("/").every(isPlainSegment);
}

const isPlainSegment = (part: string) =>
  !!part && part !== "." && part !== ".." && part !== ".git";

function overlaps(path: string, other: string) {
  return (
    path === other ||
    path.startsWith(other + "/") ||
    other.startsWith(path + "/")
  );
}

type ScopeRequest = Pick<
  Task,
  | "rootId"
  | "group"
  | "writePaths"
  | "editing"
  | "retryOf"
  | "escalatedFrom"
  | "sshDirectory"
>;

function isValidScope({ editing, sshDirectory, writePaths }: ScopeRequest) {
  if (!editing || sshDirectory || !Array.isArray(writePaths)) return false;
  return writePaths.length <= maximumWritePaths && writePaths.every(validPath);
}

function isUnrelated(task: Task, request: ScopeRequest) {
  if (task.rootId !== request.rootId || !task.writePaths?.length) return true;
  if (task.discarded || task.escalatedTo) return true;
  return !!task.group && task.group === request.group;
}

function hasPendingDelivery({ state, changeSet }: Task) {
  if (state !== "completed" || !changeSet?.patch) return false;
  return changeSet.status === "pending" || changeSet.status === "conflict";
}

function holdsScope(task: Task, request: ScopeRequest) {
  if (isUnrelated(task, request)) return false;
  if (!hasPendingDelivery(task)) return !terminalStates.includes(task.state);
  return request.retryOf !== task.id && request.escalatedFrom !== task.id;
}

export function reserveEditScope(tasks: readonly Task[], request: ScopeRequest) {
  const { writePaths } = request;
  if (writePaths === undefined) return;
  if (!isValidScope(request)) throw new Error(t("mcp.invalidToolInput"));
  for (const task of tasks) {
    if (!holdsScope(task, request)) continue;
    const path = writePaths.find((path) =>
      task.writePaths!.some((other) => overlaps(path, other)),
    );
    if (path) throw new Error(t("core.editOverlap", { path, task: task.id }));
  }
  return [...new Set(writePaths)];
}
