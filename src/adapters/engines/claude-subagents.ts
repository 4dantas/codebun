import { describeClaudeTool } from "./tool-activity";
import type { ClaudeSubagentInbox } from "./claude-subagent-inbox";
import { describeActivity, type Emit } from "./subagent-events";
import {
  claudeSubagentTracker,
  type ClaudeTracker,
} from "./claude-subagent-tracker";
import { claudeTaskTracker } from "./claude-task-events";

function trackAssistantTools(tracker: ClaudeTracker, message: any) {
  const parent = message.parent_tool_use_id;
  for (const block of message.message?.content ?? []) {
    if (parent && block.type === "text") tracker.reply(parent, block.text);
    if (block.type !== "tool_use") continue;
    if (block.name === "Agent" || block.name === "Task")
      tracker.start(
        block.id,
        block.input?.subagent_type,
        block.input?.description || block.input?.prompt,
        block.input?.run_in_background === true,
      );
    else if (parent)
      tracker.progress(
        parent,
        describeActivity(describeClaudeTool(block.name, block.input)),
      );
  }
}

function trackForegroundResults(tracker: ClaudeTracker, content: any[]) {
  for (const block of content) {
    if (block.type !== "tool_result") continue;
    if (tracker.live.get(block.tool_use_id)?.background !== false) continue;
    tracker.end(
      block.tool_use_id,
      block.is_error ? "failed" : "completed",
      typeof block.content === "string"
        ? block.content
        : block.content?.find((part: any) => part.text)?.text,
    );
  }
}

function forgetForegroundSubagents(
  tracker: ClaudeTracker,
  inbox?: ClaudeSubagentInbox,
) {
  for (const [id, subagent] of tracker.live)
    if (!subagent.background) {
      tracker.live.delete(id);
      inbox?.finish(id);
    }
}

export function claudeSubagents(emit: Emit, inbox?: ClaudeSubagentInbox) {
  const tracker = claudeSubagentTracker(emit);
  const trackTask = claudeTaskTracker(tracker, inbox);
  return (message: any) => {
    if (message?.type === "assistant") trackAssistantTools(tracker, message);
    else if (
      message?.type === "user" &&
      Array.isArray(message.message?.content)
    )
      trackForegroundResults(tracker, message.message.content);
    else if (message?.type === "result")
      forgetForegroundSubagents(tracker, inbox);
    else if (message?.type === "system") trackTask(message);
  };
}
