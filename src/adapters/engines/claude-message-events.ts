import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { t } from "../../i18n/core";
import type { EventSink } from "../../domain/types";
import { describeClaudeTool } from "./tool-activity";

export type MainContext = { tokens?: number; model?: string };

export const todoWritePlan = (input: any) =>
  (Array.isArray(input?.todos) ? input.todos : [])
    .map((todo: any) => `${todo.status}: ${todo.content}`)
    .join("\n");

export function emitSystemNotices(
  sink: EventSink,
  message: Extract<SDKMessage, { type: "system" }>,
) {
  if (message.subtype === "compact_boundary") sink.emit({ type: "compacted" });
  if (message.subtype === "api_retry")
    sink.emit({
      type: "notice",
      text: t("adapter.retrying", {
        name: "Claude",
        error: message.error_status ? `HTTP ${message.error_status}` : "",
      }),
    });
}

export function emitStreamDelta(
  sink: EventSink,
  message: Extract<SDKMessage, { type: "stream_event" }>,
) {
  if (
    message.parent_tool_use_id ||
    message.event.type !== "content_block_delta"
  )
    return "";
  const { delta } = message.event;
  if (delta.type === "thinking_delta")
    sink.emit({ type: "reasoning", text: delta.thinking });
  if (delta.type !== "text_delta") return "";
  sink.emit({ type: "text", text: delta.text });
  return delta.text;
}

function trackContext(
  sink: EventSink,
  message: Extract<SDKMessage, { type: "assistant" }>,
  mainContext: MainContext,
) {
  const used = message.message.usage;
  const occupied =
    (used?.input_tokens || 0) +
    (used?.cache_read_input_tokens || 0) +
    (used?.cache_creation_input_tokens || 0);
  if (!occupied) return;
  if (occupied !== mainContext.tokens) {
    mainContext.tokens = occupied;
    sink.emit({ type: "usage", usage: { contextTokens: occupied } });
  }
  mainContext.model = message.message.model;
}

export function emitAssistantTools(
  sink: EventSink,
  message: Extract<SDKMessage, { type: "assistant" }>,
  mainContext: MainContext,
) {
  const isMainThread = !message.parent_tool_use_id;
  if (isMainThread) trackContext(sink, message, mainContext);
  for (const block of message.message.content) {
    if (block.type !== "tool_use") continue;
    if (block.name === "TodoWrite" && isMainThread)
      sink.emit({ type: "plan", text: todoWritePlan(block.input) });
    sink.emit({
      type: "tool",
      id: block.id,
      ...describeClaudeTool(block.name, block.input),
      state: "running",
      detail: JSON.stringify(block.input),
    });
  }
}

export function emitToolResults(
  sink: EventSink,
  message: Extract<SDKMessage, { type: "user" }>,
) {
  if (!Array.isArray(message.message.content)) return;
  for (const block of message.message.content) {
    if (block.type !== "tool_result") continue;
    sink.emit({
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
