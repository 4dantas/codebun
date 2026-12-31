import type { Phase, Segment } from "../../domain/insights";
import type { Message, ToolStep } from "../../domain/types";
import { parseStep } from "../../domain/tool-step";
import { toMillis, type SessionData } from "./session-data";

const awayThresholdMs = 30 * 60_000;
const toIsoTime = (ms: number) => new Date(ms).toISOString();

const phaseOf = (message: Message, step?: ToolStep): Phase =>
  message.role !== "activity"
    ? "planning"
    : step?.kind === "edit" || step?.kind === "write"
      ? "editing"
      : step?.kind === "run"
        ? "running"
        : step?.kind === "delegate"
          ? "delegating"
          : "planning";

export function principalRows(sessionData: SessionData) {
  const taskIds = new Set(sessionData.tasks.map((task) => task.id));
  return sessionData.messages.filter(
    (message) =>
      !taskIds.has(message.actorId) &&
      !message.actorId.startsWith("call:") &&
      message.role !== "system" &&
      !(message.sender && message.sender.id !== message.actorId),
  );
}

function overlayPhase(
  segments: Segment[],
  phase: Phase,
  from: number,
  to: number,
): Segment[] {
  if (to <= from) return segments;
  const ordered: Segment[] = [];
  for (const segment of segments) {
    const start = toMillis(segment.start);
    const end = toMillis(segment.end);
    if (end <= from || start >= to) ordered.push(segment);
    else {
      if (start < from)
        ordered.push({
          ...segment,
          end: toIsoTime(from),
          durationMs: from - start,
        });
      if (end > to)
        ordered.push({
          ...segment,
          start: toIsoTime(to),
          durationMs: end - to,
        });
    }
  }
  ordered.push({
    phase,
    start: toIsoTime(from),
    end: toIsoTime(to),
    durationMs: to - from,
  });
  return ordered.sort(
    (left, right) => toMillis(left.start) - toMillis(right.start),
  );
}

function mergeAdjacentSegments(segments: Segment[]): Segment[] {
  const ordered: Segment[] = [];
  for (const segment of segments) {
    const last = ordered[ordered.length - 1];
    if (last?.phase === segment.phase && last.end === segment.start)
      ordered[ordered.length - 1] = {
        ...last,
        end: segment.end,
        durationMs: last.durationMs + segment.durationMs,
      };
    else ordered.push({ ...segment });
  }
  return ordered.filter((segment) => segment.durationMs > 0);
}

export function timeline(sessionData: SessionData): Segment[] {
  const messages = principalRows(sessionData);
  let segments: Segment[] = [];
  messages.forEach((message, index) => {
    const next = messages[index + 1];
    if (!next) return;
    const start = toMillis(message.recordedAt);
    const end = toMillis(next.recordedAt);
    const gap = end - start;
    const phase =
      next.role === "user" || gap > awayThresholdMs
        ? "waiting"
        : phaseOf(
            message,
            message.role === "activity" ? parseStep(message.text) : undefined,
          );
    segments.push({
      phase,
      start: message.recordedAt,
      end: next.recordedAt,
      durationMs: Math.max(0, gap),
    });
  });
  const asked = new Map<string, number>();
  for (const event of [...sessionData.events].sort(
    (left, right) => left.id - right.id,
  ))
    if (event.kind === "permission") {
      if (event.data.phase === "asked")
        asked.set(event.data.id, toMillis(event.at));
      else if (asked.has(event.data.id))
        segments = overlayPhase(
          segments,
          "waiting",
          asked.get(event.data.id)!,
          toMillis(event.at),
        );
    }
  return mergeAdjacentSegments(segments);
}
