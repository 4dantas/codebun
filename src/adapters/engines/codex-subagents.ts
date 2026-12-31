import { describeCodexItem } from "./tool-activity";
import { describeActivity, toSingleLine, type Emit } from "./subagent-events";
import type { NativeAgentState } from "../../domain/types";

const codexStates: Record<string, NativeAgentState> = {
  pendingInit: "running",
  running: "running",
  completed: "completed",
  errored: "failed",
  notFound: "failed",
  interrupted: "cancelled",
  shutdown: "cancelled",
};
function codexActivityState(kind: unknown): NativeAgentState {
  if (kind === "completed") return "completed";
  return kind === "interrupted" ? "cancelled" : "running";
}

function turnEndState(status: unknown): NativeAgentState {
  if (status === "failed") return "failed";
  return status === "interrupted" ? "cancelled" : "completed";
}

function collabAgentState(item: any, id: string) {
  const agent = item.agentsStates?.[id];
  if (agent) return codexStates[agent.status];
  if (item.tool === "closeAgent") return "cancelled";
  if (["spawnAgent", "resumeAgent", "sendInput"].includes(item.tool))
    return item.status === "failed" ? "failed" : "running";
  return undefined;
}

interface SubagentReport {
  title?: string;
  detail?: string;
  name?: string;
  reply?: string;
}

interface CodexReporting {
  emit: Emit;
  lastReported: Map<string, string>;
}

function reportSubagent(
  { emit, lastReported }: CodexReporting,
  id: string,
  state: NativeAgentState,
  { title, detail, name, reply }: SubagentReport = {},
) {
  const previousState = lastReported.get(id)?.split("\n")[0];
  if (state === "cancelled" && previousState && previousState !== "running")
    return;
  const report = `${state}\n${detail ?? ""}`;
  if (lastReported.get(id) === report && !title) return;
  lastReported.set(id, report);
  emit({
    type: "subagent",
    id,
    name,
    reply,
    title: title ?? "",
    state,
    detail,
    background: true,
  });
}

function trackCollabCall(reporting: CodexReporting, item: any) {
  for (const id of new Set<string>([
    ...(item.receiverThreadIds ?? []),
    ...Object.keys(item.agentsStates ?? {}),
  ])) {
    const state = collabAgentState(item, id);
    if (!state) continue;
    const message = item.agentsStates?.[id]?.message;
    reportSubagent(reporting, id, state, {
      title: item.tool === "spawnAgent" ? toSingleLine(item.prompt) : undefined,
      detail: toSingleLine(message),
      reply:
        state === "completed" && typeof message === "string"
          ? message
          : undefined,
    });
  }
}

function trackSubagentItem(reporting: CodexReporting, item: any) {
  if (item?.type === "subAgentActivity" && item.agentThreadId)
    return reportSubagent(
      reporting,
      item.agentThreadId,
      codexActivityState(item.kind),
      { name: toSingleLine(String(item.agentPath ?? "").split("/").at(-1)) },
    );
  if (item?.type === "collabAgentToolCall") trackCollabCall(reporting, item);
}

function trackSubagentThread(
  reporting: CodexReporting,
  id: string,
  { method, params }: { method: string; params: any },
) {
  if (!reporting.lastReported.has(id)) return;
  if (method === "item/started") {
    const detail = describeActivity(describeCodexItem(params.item));
    if (detail) reportSubagent(reporting, id, "running", { detail });
  } else if (
    method === "item/completed" &&
    params.item?.type === "agentMessage" &&
    params.item.text
  ) {
    reporting.emit({
      type: "subagent",
      id,
      title: "",
      state: "running",
      reply: params.item.text,
    });
  } else if (method === "turn/completed")
    reportSubagent(reporting, id, turnEndState(params.turn?.status), {
      detail: toSingleLine(params.turn?.error?.message),
    });
}

export function codexSubagents(emit: Emit) {
  const reporting: CodexReporting = { emit, lastReported: new Map() };
  return {
    item(item: any) {
      trackSubagentItem(reporting, item);
    },
    thread(id: string, method: string, params: any) {
      trackSubagentThread(reporting, id, { method, params });
    },
  };
}
