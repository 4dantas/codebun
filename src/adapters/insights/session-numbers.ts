import type {
  Comparison,
  DelegateNumbers,
  EngineNumbers,
  Numbers,
  ReportedCost,
  Segment,
} from "../../domain/insights";
import { aggregateMetrics } from "../metrics";
import { orchestration, taskEndedAt } from "./orchestration";
import type { EngineId, Message, Task } from "../../domain/types";
import { toMillis, type SessionData } from "./session-data";

const nonSummaryLine = /^(#{1,6}(\s|$)|```|~~~|[-*_=\s]+$|\|?[\s:|-]+\|?$)/;

const SUMMARY_LENGTH = 200;
const MAX_MARKED_LINE_LENGTH = 2000;

const inlineCode = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const pairedEmphasis = [
  /(?<![\w/*])\*\*(?=\S)(.*?\S)\*\*(?![\w/*])/g,
  /(?<!\w)__(?=\S)([^_]*?\s[^_]*?\S)__(?!\w)/g,
  /~~(?=\S)(.*?\S)~~/g,
];

const withoutMarkdownMarks = (line: string) => {
  const codeSpans: string[] = [];
  const masked = line
    .replace(/^(>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)+/, "")
    .replace(inlineCode, (_span, _ticks, code: string) => `\u0000${codeSpans.push(code) - 1}\u0000`)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  return pairedEmphasis
    .reduce((text, emphasis) => text.replace(emphasis, "$1"), masked)
    .replace(/\u0000(\d+)\u0000/g, (_mark, index: string) => codeSpans[Number(index)]!)
    .trim();
};

const firstLine = (text?: string) => {
  const lines = text?.split("\n").map((line) => line.trim()).filter(Boolean) ?? [];
  const summaryLine = lines.find((line) => !nonSummaryLine.test(line)) ?? lines[0]?.replace(/^#+\s*/, "");
  return summaryLine && withoutMarkdownMarks(summaryLine.slice(0, MAX_MARKED_LINE_LENGTH)).slice(0, SUMMARY_LENGTH);
};

const sessionMetrics = (sessionData: SessionData) => ({
  conversations: [sessionData.conversation],
  tasks: sessionData.tasks,
  events: sessionData.events,
});

function addReportedCost(totals: ReportedCost, reported: ReportedCost): ReportedCost {
  if (reported.costUsd !== undefined)
    totals.costUsd = (totals.costUsd ?? 0) + reported.costUsd;
  if (reported.costUsd === undefined || reported.costPartial)
    totals.costPartial = true;
  return totals;
}

function engineTotals(usage: ReturnType<typeof aggregateMetrics>["usage"]) {
  const engines = new Map<string, EngineNumbers>();
  for (const bucket of usage) {
    const key = `${bucket.engine}\u0000${bucket.model ?? ""}`;
    const totals: EngineNumbers = engines.get(key) ?? {
      engine: bucket.engine,
      model: bucket.model,
      inputTokens: 0,
      outputTokens: 0,
    };
    totals.inputTokens += bucket.inputTokens ?? 0;
    totals.outputTokens += bucket.outputTokens ?? 0;
    addReportedCost(totals, bucket);
    engines.set(key, totals);
  }
  return [...engines.values()];
}

function delegateNumbers(
  sessionData: SessionData,
  task: Task,
): DelegateNumbers {
  const { usage } = aggregateMetrics({
    ...sessionMetrics(sessionData),
    events: sessionData.events.filter((event) => event.actorId === task.id),
  });
  const start = task.startedAt ?? task.createdAt;
  const end = taskEndedAt(task);
  return {
    id: task.id,
    name: task.name,
    engine: task.engine,
    model: task.model,
    state: task.state,
    durationMs: end ? Math.max(0, toMillis(end) - toMillis(start)) : undefined,
    editing: task.editing,
    ...usage.reduce<ReportedCost>(addReportedCost, {}),
    usageReported: usage.some(
      (bucket) =>
        bucket.inputTokens !== undefined || bucket.outputTokens !== undefined,
    ),
    tokens: usage.reduce(
      (sum, bucket) =>
        sum + (bucket.inputTokens ?? 0) + (bucket.outputTokens ?? 0),
      0,
    ),
    outcome: firstLine(
      task.state === "completed" ? task.result : (task.error ?? task.result),
    ),
  };
}

function engineComparison(delegates: readonly DelegateNumbers[]) {
  const byEngine = new Map<EngineId, Comparison>();
  for (const delegate of delegates) {
    const totals: Comparison = byEngine.get(delegate.engine) ?? {
      engine: delegate.engine,
      tasks: 0,
      completed: 0,
      failed: 0,
      durationMs: 0,
      tokens: 0,
    };
    totals.tasks++;
    if (delegate.state === "completed") totals.completed++;
    if (delegate.state === "failed") totals.failed++;
    totals.durationMs += delegate.durationMs ?? 0;
    totals.tokens += delegate.tokens;
    addReportedCost(totals, delegate);
    byEngine.set(delegate.engine, totals);
  }
  return [...byEngine.values()];
}

export function summarizeNumbers(
  sessionData: SessionData,
  messages: readonly Message[],
  segments: readonly Segment[],
): Numbers {
  const times = messages.map((message) => toMillis(message.recordedAt));
  const durationMs = times.length ? Math.max(...times) - Math.min(...times) : 0;
  const waitingMs = segments
    .filter((segment) => segment.phase === "waiting")
    .reduce((sum, segment) => sum + segment.durationMs, 0);
  const total = aggregateMetrics(sessionMetrics(sessionData));
  const delegates = sessionData.tasks.map((task) =>
    delegateNumbers(sessionData, task),
  );
  const comparison = engineComparison(delegates);
  return {
    durationMs,
    activeMs: Math.max(0, durationMs - waitingMs),
    turns: messages.filter((message) => message.role === "user").length,
    engines: engineTotals(total.usage),
    delegates,
    ...(comparison.length >= 2 ? { comparison } : {}),
    ...(delegates.length
      ? {
          orchestration: orchestration(
            sessionData.tasks.map((task, index) => ({
              task,
              delegate: delegates[index]!,
            })),
          ),
        }
      : {}),
    approximate: total.approximate,
  };
}
