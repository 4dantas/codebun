import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { t } from "../../i18n/core";
import { deferred } from "./rpc";

const DELIVERY_TIMEOUT_MS = 90_000;

interface PendingMessage {
  text: string;
  delivery: ReturnType<typeof deferred<void>>;
}

export class ClaudeSubagentInbox {
  private readonly tasks = new Map<string, string>();
  private readonly pending = new Map<string, PendingMessage>();

  register(agentId: string, taskId: string) {
    if (this.tasks.get(agentId) !== taskId) this.finish(agentId);
    this.tasks.set(agentId, taskId);
  }

  finish(agentId: string) {
    const taskId = this.tasks.get(agentId);
    if (!taskId) return;
    this.tasks.delete(agentId);
    this.pending
      .get(taskId)
      ?.delivery.reject(new Error(t("core.nativeMessageUnavailable")));
    this.pending.delete(taskId);
  }

  close() {
    for (const agentId of this.tasks.keys()) this.finish(agentId);
  }

  messenger(agentId: string) {
    const taskId = this.tasks.get(agentId);
    if (!taskId) return undefined;
    return async (text: string) => {
      if (this.tasks.get(agentId) !== taskId || this.pending.has(taskId))
        throw new Error(t("core.nativeMessageUnavailable"));
      const delivery = deferred<void>();
      this.pending.set(taskId, { text, delivery });
      const timer = setTimeout(
        () => delivery.reject(new Error(t("core.nativeMessageUnavailable"))),
        DELIVERY_TIMEOUT_MS,
      );
      try {
        await delivery.promise;
      } finally {
        clearTimeout(timer);
        if (this.pending.get(taskId)?.delivery === delivery)
          this.pending.delete(taskId);
      }
    };
  }

  readonly deliver: HookCallback = async (event) => {
    const hookEventName = event.hook_event_name;
    if (hookEventName !== "PostToolUse" && hookEventName !== "SubagentStop")
      return {};
    const taskId = event.agent_id;
    if (!taskId) return {};
    const message = this.pending.get(taskId);
    if (!message) {
      if (hookEventName === "SubagentStop")
        for (const [agentId, tracked] of this.tasks)
          if (tracked === taskId) this.finish(agentId);
      return {};
    }
    this.pending.delete(taskId);
    message.delivery.resolve();
    const additionalContext = t("core.messageFrom", {
      sender: t("core.userName"),
      text: message.text,
    });
    return { hookSpecificOutput: { hookEventName, additionalContext } };
  };
}
