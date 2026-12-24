import type { EventSink, NativeAgentState } from "../../domain/types";
import { describeAcpTool, fileLocation } from "./tool-activity";
import type { AcpSessionState } from "./acp-state";
import { isToolTerminal } from "../../domain/tool-step";

const subagentStates: Record<string, NativeAgentState> = {
  completed: "completed",
  done: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "cancelled",
  canceled: "cancelled",
  interrupted: "cancelled",
};
const subagentState = (status: unknown): NativeAgentState =>
  subagentStates[String(status)] || "running";

const isUnreported = (field: unknown) =>
  field == null || (typeof field === "object" && !Object.keys(field).length);

function rememberToolCall(update: any, acpState: AcpSessionState) {
  if (update.sessionUpdate === "tool_call") acpState.toolCalls.delete(update.toolCallId);
  const reported = Object.fromEntries(Object.entries(update).filter(([, field]) => !isUnreported(field)));
  const toolCall: Record<string, unknown> = { ...acpState.toolCalls.get(update.toolCallId), ...reported };
  if (isToolTerminal(String(update.status)))
    acpState.toolCalls.delete(update.toolCallId);
  else acpState.toolCalls.set(update.toolCallId, toolCall);
  return toolCall;
}

function toolEvent(update: any, acpState: AcpSessionState) {
  const location = update.locations?.[0];
  const toolCall = rememberToolCall(update, acpState);
  return {
    type: "tool" as const,
    id: update.toolCallId,
    ...(update.sessionUpdate === "tool_call" || update.title || update.kind || update.rawInput
      ? describeAcpTool(toolCall, acpState.mcpServers.map((server) => server.name))
      : { title: "", ...fileLocation(location?.path, location?.line) }),
    state: update.status || "running",
    detail:
      update.content || update.rawOutput
        ? JSON.stringify(update.content || update.rawOutput)
        : undefined,
  };
}

function receiveSubagent(
  update: any,
  agentName: string,
  sink: EventSink,
  acpState: AcpSessionState,
) {
  const known = {
    id: String(update.id || update.toolCallId || ""),
    name: update.name || update.title,
  };
  if (known.id && !acpState.agents.some((agent) => agent.id === known.id))
    acpState.agents.push(known);
  sink.emit({
    type: "subagent",
    id: known.id,
    title: String(update.title || update.name || agentName),
    state: subagentState(update.status),
    name: update.name,
    detail: update.detail,
  });
}

function trackSessionSettings(update: any, acpState: AcpSessionState) {
  if (update.sessionUpdate === "current_mode_update")
    acpState.currentModeId = update.currentModeId;
  if (update.sessionUpdate === "config_option_update")
    acpState.configOptions = update.configOptions || [];
  if (update.sessionUpdate === "available_commands_update")
    acpState.commands = update.availableCommands || [];
}

function receiveMessageChunk(
  update: any,
  sink: EventSink,
  acpState: AcpSessionState,
) {
  if (update.content?.type !== "text") return;
  if (update.sessionUpdate === "agent_message_chunk") {
    acpState.text += update.content.text;
    sink.emit({ type: "text", text: update.content.text });
  }
  if (update.sessionUpdate === "agent_thought_chunk")
    sink.emit({ type: "reasoning", text: update.content.text });
}

export function acpUpdateListener(
  agentName: string,
  sink: EventSink,
  acpState: AcpSessionState,
) {
  return (method: string, params: any) => {
    if (method !== "session/update") return;
    const update = params.update;
    trackSessionSettings(update, acpState);
    receiveMessageChunk(update, sink, acpState);
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    )
      sink.emit(toolEvent(update, acpState));
    if (
      update.sessionUpdate === "subagent_update" ||
      (update.kind === "agent" && update.subagent)
    )
      receiveSubagent(update, agentName, sink, acpState);
    if (update.sessionUpdate === "plan")
      sink.emit({
        type: "plan",
        text: (update.entries || [])
          .map((planEntry: any) => `${planEntry.status}: ${planEntry.content}`)
          .join("\n"),
      });
    if (update.sessionUpdate === "usage_update") {
      acpState.contextUsage = {
        contextTokens: update.used,
        contextWindow: update.size,
        source: "estimated",
        estimated: true,
      };
      sink.emit({ type: "usage", usage: acpState.contextUsage });
    }
  };
}
