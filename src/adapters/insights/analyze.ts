import type {
  Comparison,
  DelegateNumbers,
  EngineNumbers,
  Numbers,
  Phase,
  Problem,
  Report,
  ReportedCost,
  Segment,
} from "../../domain/insights";
import { aggregateMetrics, type MetricsEvent } from "../metrics";
import { orchestration, taskEndedAt } from "./orchestration";
import type {
  Conversation,
  EngineId,
  Message,
  Task,
  ToolStep,
} from "../../domain/types";
import { parseStep } from "../../domain/tool-step";

export interface SessionData {
  conversation: Conversation;
  messages: readonly Message[];
  tasks: readonly Task[];
  events: readonly MetricsEvent[];
}

export const longWaitMs = 60_000;
const awayThresholdMs = 30 * 60_000;
const testCommand =
  /\b(test|tests|vitest|jest|pytest|mocha|rspec|phpunit)\b|go test|cargo test/i;
const isFailedState = (state: string) => /fail|error/i.test(state);
const toMillis = (at: string) => Date.parse(at);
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

function principalRows(sessionData: SessionData) {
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

type ActivityStep = { row: Message; step: ToolStep };

const isTestRun = (step: ToolStep) =>
  step.kind === "run" && testCommand.test(step.target ?? "");

function groupSteps(steps: ActivityStep[], keyOf: (step: ToolStep) => string) {
  const groups = new Map<string, ActivityStep[]>();
  for (const activity of steps)
    groups.set(keyOf(activity.step), [
      ...(groups.get(keyOf(activity.step)) ?? []),
      activity,
    ]);
  return groups;
}

const originOf = ({ row: message }: ActivityStep) => ({
  messageId: message.id,
  actorId: message.actorId,
  at: message.recordedAt,
});

function repeatedErrorProblems(steps: ActivityStep[]): Omit<Problem, "id">[] {
  const failures = groupSteps(
    steps.filter(({ step }) => isFailedState(step.state) && !isTestRun(step)),
    (step) => `${step.title}\u0000${step.target ?? ""}`,
  );
  return [...failures.values()]
    .filter((repeated) => repeated.length >= 2)
    .map((repeated) => ({
      kind: "repeated-error",
      subject: [repeated[0]!.step.title, repeated[0]!.step.target]
        .filter(Boolean)
        .join(" "),
      count: repeated.length,
      ...originOf(repeated[0]!),
    }));
}

function testRunProblems(steps: ActivityStep[]): Omit<Problem, "id">[] {
  const found: Omit<Problem, "id">[] = [];
  const runsByCommand = groupSteps(
    steps.filter(({ step }) => isTestRun(step)),
    (step) => step.target!,
  );
  for (const [command, runs] of runsByCommand) {
    const firstFailure = runs.findIndex(({ step }) =>
      isFailedState(step.state),
    );
    if (firstFailure < 0) continue;
    const hasRecovered = runs
      .slice(firstFailure)
      .some(({ step }) => /complete|done|success/i.test(step.state));
    found.push({
      kind: hasRecovered ? "test-recovered" : "test-failing",
      subject: command,
      count: runs.filter(({ step }) => isFailedState(step.state)).length,
      ...originOf(runs[firstFailure]!),
    });
  }
  return found;
}

function longWaitProblems(
  sessionData: SessionData,
  messages: readonly Message[],
): Omit<Problem, "id">[] {
  const found: Omit<Problem, "id">[] = [];
  const end = messages.length ? toMillis(messages[messages.length - 1]!.recordedAt) : 0;
  const asked = new Map<string, string>();
  const answered = new Set<string>();
  for (const event of [...sessionData.events].sort(
    (left, right) => left.id - right.id,
  ))
    if (event.kind === "permission") {
      if (event.data.phase === "asked") asked.set(event.data.id, event.at);
      else if (asked.has(event.data.id)) {
        answered.add(event.data.id);
        const wait = toMillis(event.at) - toMillis(asked.get(event.data.id)!);
        if (wait >= longWaitMs)
          found.push(
            longWaitProblem(
              event.data.isQuestion,
              wait,
              asked.get(event.data.id)!,
              messages,
            ),
          );
      }
    }
  for (const [id, askedAt] of asked)
    if (!answered.has(id) && end - toMillis(askedAt) >= longWaitMs)
      found.push(
        longWaitProblem(false, end - toMillis(askedAt), askedAt, messages),
      );
  return found;
}

function unfinishedTaskProblems(
  sessionData: SessionData,
  messages: readonly Message[],
): Omit<Problem, "id">[] {
  const found: Omit<Problem, "id">[] = [];
  for (const task of sessionData.tasks)
    if (task.state === "cancelled" || task.state === "failed")
      found.push({
        kind: task.state === "cancelled" ? "task-cancelled" : "task-failed",
        subject: task.name ?? task.id,
        count: 1,
        actorId: task.id,
        messageId: messages.find(
          (message) =>
            message.actorId !== task.id && message.recordedAt >= task.updatedAt,
        )?.id,
        at: task.updatedAt,
      });
  return found;
}

function findProblems(
  sessionData: SessionData,
  messages: readonly Message[],
): Problem[] {
  const steps = messages
    .filter((message) => message.role === "activity")
    .map((message) => ({ row: message, step: parseStep(message.text) }));
  const found = [
    ...repeatedErrorProblems(steps),
    ...testRunProblems(steps),
    ...longWaitProblems(sessionData, messages),
    ...unfinishedTaskProblems(sessionData, messages),
  ];
  return found
    .sort((left, right) => left.at.localeCompare(right.at))
    .map((problem, index) => ({ ...problem, id: `p${index + 1}` }));
}

function longWaitProblem(
  question: boolean,
  durationMs: number,
  at: string,
  messages: readonly Message[],
): Omit<Problem, "id"> {
  const message = messages.find((candidate) => candidate.recordedAt >= at);
  return {
    kind: "long-wait",
    subject: question ? "question" : "permission",
    count: 1,
    durationMs,
    messageId: message?.id,
    actorId: message?.actorId,
    at,
  };
}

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

function summarizeNumbers(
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

export function analyzeSession(sessionData: SessionData): Report {
  const messages = principalRows(sessionData);
  const segments = timeline(sessionData);
  return {
    version: 1,
    conversationId: sessionData.conversation.id,
    title: sessionData.conversation.title,
    engine: sessionData.conversation.engine,
    request: messages
      .find((message) => message.role === "user")
      ?.text.slice(0, 4000),
    timeline: segments,
    numbers: summarizeNumbers(sessionData, messages, segments),
    problems: findProblems(sessionData, messages),
  };
}
