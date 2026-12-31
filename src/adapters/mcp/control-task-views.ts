import { terminalStates, type Task } from "../../domain/types";
import { agentName } from "../../domain/agent-identity";

export function taskView(task: Task) {
  const {
    prompt,
    routeInput,
    shadowRoute,
    routeReason,
    tierReason,
    conversationId,
    nativeId,
    generation,
    dispatched,
    recoveryId,
    recoveryTarget,
    recoveryDigest,
    changeSet,
    review,
    result,
    error,
    ...rest
  } = task;
  const ended = terminalStates.includes(task.state);
  return {
    ...rest,
    name: agentName(task),
    ...(changeSet && {
      changeSet: {
        status: changeSet.status,
        worktree: changeSet.worktree,
        filesChanged: changeSet.filesChanged,
        linesAdded: changeSet.linesAdded,
        linesRemoved: changeSet.linesRemoved,
        conflicts: changeSet.conflicts,
        error: changeSet.error,
      },
    }),
    ...(error && { error }),
    ...(ended && { result, review }),
  };
}

export function listedTask(task: Task) {
  const view = taskView(task);
  return {
    ...view,
    promptPreview: task.prompt.slice(0, 160),
    result:
      view.result && view.result.length > 600
        ? `${view.result.slice(0, 600)}… [shortened; wait_agent returns it in full]`
        : view.result,
    review: undefined,
  };
}
