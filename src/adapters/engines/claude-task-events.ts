import { toSingleLine } from "./subagent-events";
import type { ClaudeTracker } from "./claude-subagent-tracker";
import type { ClaudeSubagentInbox } from "./claude-subagent-inbox";
import type { NativeAgentState } from "../../domain/types";

function isLocalAgentTask(tracker: ClaudeTracker, message: any) {
  if (message.ambient) return false;
  if (message.task_type) return message.task_type === "local_agent";
  return !!message.subagent_type || tracker.live.has(message.tool_use_id);
}

const finishedTaskState = (status: unknown): NativeAgentState =>
  status === "completed" || status === "failed" ? status : "cancelled";

function trackTaskPatch(tracker: ClaudeTracker, id: string, patch: any) {
  if (typeof patch.is_backgrounded === "boolean")
    tracker.moveToBackground(id, patch.is_backgrounded);
  if (patch.status === "failed") tracker.end(id, "failed", patch.error);
  else if (patch.status === "killed") tracker.end(id, "cancelled", patch.error);
}

interface TaskTracking {
  tracker: ClaudeTracker;
  inbox?: ClaudeSubagentInbox;
  subagentByTask: Map<string, string>;
}

function startTask(
  { tracker, inbox, subagentByTask }: TaskTracking,
  message: any,
) {
  if (!isLocalAgentTask(tracker, message)) return;
  const id = message.tool_use_id ?? message.task_id;
  subagentByTask.set(message.task_id, id);
  if (message.task_id) inbox?.register(id, message.task_id);
  tracker.start(
    id,
    message.subagent_type,
    message.description || message.prompt,
    typeof message.is_backgrounded === "boolean"
      ? message.is_backgrounded
      : undefined,
  );
}

function endVanishedBackgroundTasks(
  { tracker, subagentByTask }: TaskTracking,
  tasks: any[],
) {
  const running = new Set(tasks.map((task) => task.task_id));
  for (const [taskId, id] of subagentByTask)
    if (!running.has(taskId) && tracker.live.get(id)?.background)
      tracker.end(id, "completed");
}

function updateTask(
  { tracker, subagentByTask }: TaskTracking,
  message: any,
) {
  const id = subagentByTask.get(message.task_id) ?? message.tool_use_id;
  if (!id) return;
  if (message.subtype === "task_progress")
    tracker.progress(
      id,
      toSingleLine(message.summary) ?? toSingleLine(message.last_tool_name),
    );
  else if (message.subtype === "task_updated")
    trackTaskPatch(tracker, id, message.patch ?? {});
  else if (message.subtype === "task_notification")
    tracker.end(id, finishedTaskState(message.status), message.summary);
}

export function claudeTaskTracker(
  tracker: ClaudeTracker,
  inbox?: ClaudeSubagentInbox,
) {
  const tracking: TaskTracking = { tracker, inbox, subagentByTask: new Map() };
  return (message: any) => {
    if (message.subtype === "task_started")
      return startTask(tracking, message);
    if (message.subtype === "background_tasks_changed")
      return endVanishedBackgroundTasks(tracking, message.tasks ?? []);
    updateTask(tracking, message);
  };
}
