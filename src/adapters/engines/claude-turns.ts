import { randomUUID } from "node:crypto";
import type {
  Query,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { t } from "../../i18n/core";
import { nativeAuthenticationError } from "./native-authentication";
import type { EventSink, TurnResult } from "../../domain/types";
import type { ClaudePromptStream } from "./claude-metadata";
import { withTimeout } from "./model-settings";
import { deferred, OutcomeUnknownError } from "./rpc";
import { ClaudeSubagentInbox } from "./claude-subagent-inbox";
import { claudeSubagents } from "./subagents";
import { resultUsage } from "./claude-result-usage";
import {
  emitAssistantTools,
  emitStreamDelta,
  emitSystemNotices,
  emitToolResults,
  type MainContext,
} from "./claude-message-events";

export { todoWritePlan } from "./claude-message-events";

export class ClaudeTurns {
  sessionId: string;
  private active?: ReturnType<typeof deferred<TurnResult>>;
  private closed = false;
  private cancelled = false;
  private text = "";
  private readonly steered = new Set<string>();
  private readonly mainContext: MainContext = {};
  readonly inbox = new ClaudeSubagentInbox();
  private readonly trackSubagents: ReturnType<typeof claudeSubagents>;

  constructor(
    private readonly sink: EventSink,
    private readonly prompts: ClaudePromptStream,
    resumedSessionId?: string,
  ) {
    this.sessionId = resumedSessionId || "";
    this.trackSubagents = claudeSubagents((event) => {
      if (event.state !== "running") this.inbox.finish(event.id);
      sink.emit(event);
    }, this.inbox);
  }

  async consume(stream: Query) {
    try {
      for await (const message of stream) this.receive(message);
    } catch (error) {
      this.active?.reject(
        new OutcomeUnknownError(
          error instanceof Error ? error.message : String(error),
        ),
      );
      this.active = undefined;
    } finally {
      this.closed = true;
      this.inbox.close();
      this.active?.reject(
        new OutcomeUnknownError(t("claude.sessionEndedEarly")),
      );
      this.active = undefined;
    }
  }

  async start(prompt: string) {
    if (this.closed) throw new Error(t("claude.sessionEnded"));
    if (this.active)
      throw new Error(t("adapter.turnRunning", { name: "Claude" }));
    this.text = "";
    this.cancelled = false;
    this.active = deferred<TurnResult>();
    const turnFinished = this.active.promise;
    this.prompts.push(prompt, randomUUID());
    return turnFinished;
  }

  async steer(prompt: string) {
    if (this.closed) throw new Error(t("claude.sessionEnded"));
    if (!this.active) throw new Error(t("adapter.noTurn", { name: "Claude" }));
    const uuid = randomUUID();
    this.steered.add(uuid);
    this.prompts.push(prompt, uuid);
  }

  async interrupt(stream: Query) {
    if (!this.active) return;
    this.cancelled = true;
    const interrupted = this.active;
    await stream.interrupt();
    await withTimeout(
      interrupted.promise,
      15000,
      () =>
        new OutcomeUnknownError(
          t("adapter.cancelUnconfirmed", { name: "Claude" }),
        ),
    );
  }

  private receive(message: SDKMessage) {
    if (message.type === "system" && message.subtype === "init") {
      this.sessionId = message.session_id;
      this.sink.emit({ type: "session", id: this.sessionId });
    }
    this.trackSubagents(message);
    if (message.type === "system") emitSystemNotices(this.sink, message);
    if (message.type === "stream_event")
      this.text += emitStreamDelta(this.sink, message);
    if (message.type === "assistant")
      emitAssistantTools(this.sink, message, this.mainContext);
    if (message.type === "user") emitToolResults(this.sink, message);
    if (message.type === "result") this.receiveResult(message);
  }

  private receiveResult(message: SDKResultMessage) {
    this.sink.emit({
      type: "usage",
      usage: resultUsage(message, this.mainContext.model),
    });
    for (const uuid of message.user_message_uuids ?? [])
      this.steered.delete(uuid);
    if (this.hasSteeredPromptPending(message)) return;
    const finished = this.active;
    this.active = undefined;
    this.steered.clear();
    if (finished) this.settle(finished, message);
  }

  private hasSteeredPromptPending(message: SDKResultMessage) {
    if (!this.active || this.cancelled) return false;
    if (message.subtype !== "success" || message.is_error) return false;
    return message.user_message_uuids
      ? this.steered.size > 0
      : (message.queued_turn_count ?? 0) > 0;
  }

  private settle(
    turn: ReturnType<typeof deferred<TurnResult>>,
    message: SDKResultMessage,
  ) {
    const failure = (reason: string) =>
      nativeAuthenticationError(new Error(reason), "claude") || new Error(reason);
    if (message.subtype === "success" && message.is_error)
      turn.reject(failure(message.result));
    else if (message.subtype === "success") {
      if (!this.text && message.result) {
        this.text = message.result;
        this.sink.emit({ type: "text", text: this.text });
      }
      turn.resolve({
        text: this.text,
        status: this.cancelled ? "cancelled" : "completed",
      });
    } else if (this.cancelled)
      turn.resolve({ text: this.text, status: "cancelled" });
    else turn.reject(failure(message.errors.join("\n") || message.subtype));
  }
}
