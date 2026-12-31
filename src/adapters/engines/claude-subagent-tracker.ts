import { toSingleLine, type Emit, type StartSubagent } from "./subagent-events";
import type { NativeAgentState } from "../../domain/types";

export function claudeSubagentTracker(emit: Emit) {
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

export type ClaudeTracker = ReturnType<typeof claudeSubagentTracker>;
