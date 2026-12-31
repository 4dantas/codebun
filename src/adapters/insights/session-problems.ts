import type { Problem } from "../../domain/insights";
import type { Message, ToolStep } from "../../domain/types";
import { parseStep } from "../../domain/tool-step";
import { toMillis, type SessionData } from "./session-data";

export const longWaitMs = 60_000;
const testCommand =
  /\b(test|tests|vitest|jest|pytest|mocha|rspec|phpunit)\b|go test|cargo test/i;
const isFailedState = (state: string) => /fail|error/i.test(state);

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

export function findProblems(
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
