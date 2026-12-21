import { describeClaudeTool, describeCodexItem } from "./tool-activity";
import type { ClaudeSubagentInbox } from "./claude-subagent-inbox";
import type { ToolActivity } from "./tool-activity";
import type { EngineEvent, NativeAgentState } from "../../domain/types";

type Emit = (event: Extract<EngineEvent, { type: "subagent" }>) => void;

const toSingleLine = (value: unknown) =>
  typeof value === "string"
    ? value.trim().split("\n")[0]!.slice(0, 200) || undefined
    : undefined;
const describeActivity = (step?: ToolActivity) =>
  step && toSingleLine([step.title, step.target].filter(Boolean).join(" "));

type StartSubagent = (
  id: string,
  name: unknown,
  title: unknown,
  background?: boolean,
) => void;

function claudeSubagentTracker(emit: Emit) {
  const live = new Map<string, { background: boolean; detail?: string }>();
  const start: StartSubagent = (id, name, title, background) => {
    const subagent = live.get(id) ?? { background: false };
    if (background !== undefined) subagent.background = background;
    live.set(id, subagent);
    emit({
      type: "subagent",
      id,
      name: typeof name === "string" && name ? name : undefined,
      title: toSingleLine(title) ?? "",
      state: "running",
      background: subagent.background,
    });
  };
  const progress = (id: string, detail?: string) => {
    const subagent = live.get(id);
    if (!subagent || !detail || subagent.detail === detail) return;
    subagent.detail = detail;
    emit({ type: "subagent", id, title: "", state: "running", detail });
  };
  const reply = (id: string, text: string) => {
    if (live.has(id) && text.trim())
      emit({ type: "subagent", id, title: "", state: "running", reply: text });
  };
  const end = (id: string, state: NativeAgentState, detail?: unknown) => {
    if (!live.delete(id)) return;
    emit({
      type: "subagent",
      id,
      title: "",
      state,
      detail: toSingleLine(detail),
      reply: typeof detail === "string" && state === "completed" ? detail : undefined,
    });
  };
  const moveToBackground = (id: string, background: boolean) => {
    const subagent = live.get(id);
    if (!subagent) return;
    subagent.background = background;
    emit({
      type: "subagent",
      id,
      title: "",
      state: "running",
      background: subagent.background,
    });
  };
  return { live, start, progress, reply, end, moveToBackground };
}

type ClaudeTracker = ReturnType<typeof claudeSubagentTracker>;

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

function claudeTaskTracker(tracker: ClaudeTracker, inbox?: ClaudeSubagentInbox) {
  const subagentByTask = new Map<string, string>();
  const startTask = (message: any) => {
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
  };
  const endVanishedBackgroundTasks = (tasks: any[]) => {
    const running = new Set(tasks.map((task) => task.task_id));
    for (const [taskId, id] of subagentByTask)
      if (!running.has(taskId) && tracker.live.get(id)?.background)
        tracker.end(id, "completed");
  };
  return (message: any) => {
    if (message.subtype === "task_started") return startTask(message);
    if (message.subtype === "background_tasks_changed")
      return endVanishedBackgroundTasks(message.tasks ?? []);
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
  };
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
    else if (message?.type === "result") {
      for (const [id, subagent] of tracker.live)
        if (!subagent.background) {
          tracker.live.delete(id);
          inbox?.finish(id);
        }
    } else if (message?.type === "system") trackTask(message);
  };
}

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

export function codexSubagents(emit: Emit) {
  const lastReported = new Map<string, string>();
  const update = (
    id: string,
    state: NativeAgentState,
    fields: { title?: string; detail?: string; name?: string; reply?: string } = {},
  ) => {
    const { title, detail, name, reply } = fields;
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
  };
  const trackCollabCall = (item: any) => {
    for (const id of new Set<string>([
      ...(item.receiverThreadIds ?? []),
      ...Object.keys(item.agentsStates ?? {}),
    ])) {
      const state = collabAgentState(item, id);
      if (!state) continue;
      const message = item.agentsStates?.[id]?.message;
      update(id, state, {
        title: item.tool === "spawnAgent" ? toSingleLine(item.prompt) : undefined,
        detail: toSingleLine(message),
        reply: state === "completed" && typeof message === "string" ? message : undefined,
      });
    }
  };
  return {
    item(item: any) {
      if (item?.type === "subAgentActivity" && item.agentThreadId)
        return update(item.agentThreadId, codexActivityState(item.kind), {
          name: toSingleLine(String(item.agentPath ?? "").split("/").at(-1)),
        });
      if (item?.type === "collabAgentToolCall") trackCollabCall(item);
    },
    thread(id: string, method: string, params: any) {
      if (!lastReported.has(id)) return;
      if (method === "item/started") {
        const detail = describeActivity(describeCodexItem(params.item));
        if (detail) update(id, "running", { detail });
      } else if (method === "item/completed" && params.item?.type === "agentMessage" && params.item.text) {
        emit({ type: "subagent", id, title: "", state: "running", reply: params.item.text });
      } else if (method === "turn/completed")
        update(id, turnEndState(params.turn?.status), {
          detail: toSingleLine(params.turn?.error?.message),
        });
    },
  };
}
