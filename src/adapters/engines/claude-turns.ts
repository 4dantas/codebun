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
import { describeClaudeTool } from "./tool-activity";

export const todoWritePlan = (input: any) =>
  (Array.isArray(input?.todos) ? input.todos : [])
    .map((todo: any) => `${todo.status}: ${todo.content}`)
    .join("\n");

type MainContext = { tokens?: number; model?: string };

type TokenCount =
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheCreationTokens";

function resultUsage(
  message: SDKResultMessage,
  contextModel: string | undefined,
) {
  const models = Object.fromEntries(
    Object.entries(message.modelUsage ?? {}).map(([model, usage]) => [
      model,
      {
        inputTokens:
          usage.inputTokens +
          (usage.cacheReadInputTokens || 0) +
          (usage.cacheCreationInputTokens || 0),
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens || 0,
        cacheCreationTokens: usage.cacheCreationInputTokens || 0,
        costUsd: usage.costUSD,
      },
    ]),
  );
  const perModel = Object.values(models);
  const hasPerModel = perModel.length > 0;
  const sum = (count: TokenCount) =>
    perModel.reduce((total, model) => total + (model[count] || 0), 0);
  const windows = Object.entries(message.modelUsage ?? {});
  const contextWindow = (windows.find(([model]) => model === contextModel) ??
    windows.find(
      ([model, usage]) =>
        !!contextModel &&
        (model.startsWith(`${contextModel}[`) ||
          usage.canonicalModel === contextModel),
    ) ??
    (windows.length === 1 ? windows[0] : undefined))?.[1].contextWindow;
  return {
    inputTokens: hasPerModel
      ? sum("inputTokens")
      : message.usage.input_tokens +
        (message.usage.cache_read_input_tokens || 0) +
        (message.usage.cache_creation_input_tokens || 0),
    outputTokens: hasPerModel
      ? sum("outputTokens")
      : message.usage.output_tokens,
    cacheReadTokens: hasPerModel
      ? sum("cacheReadTokens")
      : (message.usage.cache_read_input_tokens ?? undefined),
    cacheCreationTokens: hasPerModel
      ? sum("cacheCreationTokens")
      : (message.usage.cache_creation_input_tokens ?? undefined),
    costUsd: hasPerModel ? message.total_cost_usd : undefined,
    cumulative: hasPerModel,
    source: hasPerModel ? ("cumulative" as const) : ("estimated" as const),
    estimated: true,
    models: hasPerModel ? models : undefined,
    contextWindow,
  };
}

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
    if (message.type === "system") this.receiveSystem(message);
    if (message.type === "stream_event") this.receiveDelta(message);
    if (message.type === "assistant") this.receiveAssistant(message);
    if (message.type === "user") this.receiveToolResults(message);
    if (message.type === "result") this.receiveResult(message);
  }

  private receiveSystem(message: Extract<SDKMessage, { type: "system" }>) {
    if (message.subtype === "compact_boundary")
      this.sink.emit({ type: "compacted" });
    if (message.subtype === "api_retry")
      this.sink.emit({
        type: "notice",
        text: t("adapter.retrying", {
          name: "Claude",
          error: message.error_status ? `HTTP ${message.error_status}` : "",
        }),
      });
  }

  private receiveDelta(message: Extract<SDKMessage, { type: "stream_event" }>) {
    if (
      message.parent_tool_use_id ||
      message.event.type !== "content_block_delta"
    )
      return;
    const { delta } = message.event;
    if (delta.type === "text_delta") {
      this.text += delta.text;
      this.sink.emit({ type: "text", text: delta.text });
    }
    if (delta.type === "thinking_delta")
      this.sink.emit({ type: "reasoning", text: delta.thinking });
  }

  private receiveAssistant(
    message: Extract<SDKMessage, { type: "assistant" }>,
  ) {
    const isMainThread = !message.parent_tool_use_id;
    if (isMainThread) this.trackContext(message);
    for (const block of message.message.content) {
      if (block.type !== "tool_use") continue;
      if (block.name === "TodoWrite" && isMainThread)
        this.sink.emit({ type: "plan", text: todoWritePlan(block.input) });
      this.sink.emit({
        type: "tool",
        id: block.id,
        ...describeClaudeTool(block.name, block.input),
        state: "running",
        detail: JSON.stringify(block.input),
      });
    }
  }

  private trackContext(message: Extract<SDKMessage, { type: "assistant" }>) {
    const used = message.message.usage;
    const occupied =
      (used?.input_tokens || 0) +
      (used?.cache_read_input_tokens || 0) +
      (used?.cache_creation_input_tokens || 0);
    if (!occupied) return;
    if (occupied !== this.mainContext.tokens) {
      this.mainContext.tokens = occupied;
      this.sink.emit({ type: "usage", usage: { contextTokens: occupied } });
    }
    this.mainContext.model = message.message.model;
  }

  private receiveToolResults(message: Extract<SDKMessage, { type: "user" }>) {
    if (!Array.isArray(message.message.content)) return;
    for (const block of message.message.content) {
      if (block.type !== "tool_result") continue;
      this.sink.emit({
        type: "tool",
        id: block.tool_use_id,
        title: "",
        state: block.is_error ? "failed" : "completed",
        detail:
          typeof block.content === "string"
            ? block.content
            : block.content?.map((part: any) => part.text || "").join("\n"),
      });
    }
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
    const isQueued = message.user_message_uuids
      ? this.steered.size > 0
      : (message.queued_turn_count ?? 0) > 0;
    return (
      !!this.active &&
      isQueued &&
      message.subtype === "success" &&
      !message.is_error &&
      !this.cancelled
    );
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
