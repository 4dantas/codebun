import type { Message } from "../../contracts/protocol";
import { parseStep } from "../../../../src/domain/tool-step";
import { stepLabel, stepStatus, type StepStatus } from "../../../../src/presentation/activity";
import { formatDuration } from "../../../../src/presentation/format";

export type ActivityState = StepStatus | "unfinished";

export interface ActivityStep {
  id: number;
  label: string;
  state: ActivityState;
  detail?: string;
  location?: string;
  durationMs?: number;
  repeatCount: number;
}

export type ThreadItem =
  | { kind: "message"; message: Message; previous?: Message }
  | { kind: "activity"; id: number; steps: ActivityStep[] };

export interface ActivitySummary {
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  running: number;
  unfinished: number;
  durationMs?: number;
}

const MILLISECONDS_PER_SECOND = 1000;
const shownRoles = new Set<Message["role"]>(["user", "assistant", "system"]);

const readDuration = (candidate: unknown) =>
  typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
    ? candidate
    : undefined;

function readLocation(path: unknown, line: unknown) {
  if (typeof path !== "string" || !path.trim()) return undefined;
  return typeof line === "number" && Number.isInteger(line) && line > 0
    ? `${path}:${line}`
    : path;
}

export function readActivityStep(message: Message, isLive: boolean): ActivityStep {
  const step = parseStep(message.text);
  const status = stepStatus(step.state);
  const detail = typeof step.detail === "string" ? step.detail.trim() : "";
  const label = stepLabel(step, status);
  const location = readLocation(step.path, step.line);
  return {
    id: message.id,
    label,
    state: status === "running" && !isLive ? "unfinished" : status,
    detail: detail || undefined,
    location: location && !label.includes(location) ? location : undefined,
    durationMs: readDuration(step.durationMs),
    repeatCount: 1,
  };
}

const addDurations = (first?: number, second?: number) =>
  first === undefined && second === undefined ? undefined : (first ?? 0) + (second ?? 0);

export function mergeRepeatedSteps(steps: ActivityStep[]): ActivityStep[] {
  const merged: ActivityStep[] = [];
  for (const step of steps) {
    const last = merged.at(-1);
    const isRepeat =
      last &&
      last.label === step.label &&
      last.state === step.state &&
      last.location === step.location &&
      !last.detail &&
      !step.detail;
    if (!isRepeat) {
      merged.push({ ...step });
      continue;
    }
    last.repeatCount += step.repeatCount;
    last.durationMs = addDurations(last.durationMs, step.durationMs);
  }
  return merged;
}

export function groupThreadRows(rows: Message[], activeActors: boolean | ReadonlySet<string>): ThreadItem[] {
  const lastTurn = rows.findLastIndex((row) => row.role === "user" && !row.sender);
  const items: ThreadItem[] = [];
  let previousMessage: Message | undefined;
  for (const [index, row] of rows.entries()) {
    if (row.role === "activity") {
      const last = items.at(-1);
      const active = typeof activeActors === "boolean" ? activeActors : activeActors.has(row.actorId);
      const step = readActivityStep(row, active && index >= lastTurn);
      if (last?.kind === "activity") last.steps.push(step);
      else items.push({ kind: "activity", id: row.id, steps: [step] });
      continue;
    }
    if (!shownRoles.has(row.role)) continue;
    items.push({ kind: "message", message: row, previous: previousMessage });
    previousMessage = row;
  }
  return items.map((item) =>
    item.kind === "activity" ? { ...item, steps: mergeRepeatedSteps(item.steps) } : item,
  );
}

export function summarizeActivity(steps: ActivityStep[]): ActivitySummary {
  const summary: ActivitySummary = {
    total: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
    running: 0,
    unfinished: 0,
  };
  for (const step of steps) {
    summary.total += step.repeatCount;
    summary[step.state] += step.repeatCount;
    summary.durationMs = addDurations(summary.durationMs, step.durationMs);
  }
  return summary;
}

export function formatStepDuration(durationMs: number) {
  return durationMs < MILLISECONDS_PER_SECOND
    ? `${Math.round(durationMs)}ms`
    : formatDuration(durationMs);
}
