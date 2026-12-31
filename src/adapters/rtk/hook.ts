import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { execWithDeadline } from "./exec";

export const claudeHook =
  (executable: string): HookCallback =>
  async (event) => {
    try {
      if (event.hook_event_name !== "PreToolUse" || event.tool_name !== "Bash")
        return {};
      const input = event.tool_input as Record<string, unknown>;
      const { text } = await execWithDeadline(
        [executable, "hook", "claude"],
        JSON.stringify(event),
        event.cwd || undefined,
      );
      const command =
        text && JSON.parse(text).hookSpecificOutput?.updatedInput?.command;
      if (typeof command !== "string" || !command || command === input.command)
        return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          updatedInput: { ...input, command },
        },
      };
    } catch {
      return {};
    }
  };
