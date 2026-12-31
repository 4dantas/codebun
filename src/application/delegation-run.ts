import { sharedReportContext } from "./task-reports";
import { t } from "../i18n/core";
import { limitReachedNotice } from "./goal-verification";
import type { Actor } from "./actor";
import { agentLabel, agentName } from "../domain/agent-identity";
import { authenticationError } from "./authentication";
import { evaluateTaskOutcome, hasReplacementTask } from "./delegation-routing";
import { recordReviewResult } from "./delegation-review";
import type { Task, TurnResult, Workspace } from "../domain/types";
import { errorMessage, OutcomeUnknownError } from "../domain/types";
import { type DelegationContext, requestReview } from "./delegation";
import { exhaustedGoalLimit, startQueuedTasks } from "./delegation-queue";
import { interruptTask } from "./delegation-control";
import { escalate } from "./delegation-escalation";
import { report } from "./delegation-report";

export async function runTask(
  coordinator: DelegationContext,
  actor: Actor,
): Promise<void> {
  const task = actor.task!;
  try {
    const root = coordinator.conversation.workspace.folders.find(
      (folder) => folder.id === task.rootId,
    )!;
    await openDelegateSession(coordinator, actor, root);
    if (!markRunning(coordinator, actor, task)) return;
    if (coordinator.closing) throw new Error(t("core.sessionClosing"));
    const prompt = delegationPrompt(task, root) + sharedReportContext(task, coordinator.tasks);
    await runDelegateTurns(coordinator, { actor, task }, prompt);
  } catch (error) {
    recordDelegateFailure(coordinator, actor, task, error);
  } finally {
    await finalizeDelegateTask(coordinator, actor, task);
  }
}

async function openDelegateSession(
  coordinator: DelegationContext,
  actor: Actor,
  root: Workspace["folders"][number],
) {
  const task = actor.task!;
  if (coordinator.executionMode?.() === "isolated") task.isolated = true;
  task.executionTarget ??= coordinator.delegateTarget?.(task);
  if (task.executionTarget) task.isolated = true;
  if (task.isolated || task.placementReason) coordinator.saveTask(task);
  if (task.editing && !task.changeSet && !task.sshDirectory) {
    task.changeSet = await coordinator.changes.prepare(root, {
      runActions: !task.isolated,
    });
    coordinator.saveTask(task);
  }
  await coordinator.open(actor, task.editing ? "code" : "plan", {
    model: task.model,
    rootId: task.rootId,
  });
}

function markRunning(coordinator: DelegationContext, actor: Actor, task: Task): boolean {
  if (actor.state === "cancelling") {
    task.state = actor.state = "cancelled";
    return false;
  }
  const limit = exhaustedGoalLimit(coordinator);
  if (limit) {
    task.state = actor.state = "cancelled";
    task.error = limitReachedNotice(limit);
    return false;
  }
  task.nativeId = actor.session!.id;
  task.model = actor.metrics?.model;
  task.effort = actor.metrics?.effort;
  task.state = "running";
  actor.state = "running";
  coordinator.saveTask(task);
  return true;
}

function delegationPrompt(
  task: Task,
  root: Workspace["folders"][number],
): string {
  if (task.sshDirectory) return task.prompt;
  if (task.isolated)
    return [task.prompt, "This is an isolated copy of one project without desktop MCP or Git history. Report any unavailable commands.",
      task.timeoutMs && ("Time limit in seconds: " + Math.ceil(task.timeoutMs / 1000)),
      "Return your findings and actual test commands/results."].filter(Boolean).join("\n");
  return `TASK ${agentLabel(task)}\nRoot: ${root.name}\nExecution directory: ${task.changeSet?.executionRoot || root.path}\n${setupNote(task)}${timeLimitNote(task)}${task.prompt}\nReturn your findings and actual test commands/results. Coordinate using CodeBun tools.`;
}

const setupNote = (task: Task) =>
  task.changeSet?.setupLog?.startsWith("$ ")
    ? "The repository's worktree setup already ran here, so dependencies should be in place.\n"
    : "";

const timeLimitNote = (task: Task) =>
  task.timeoutMs
    ? `Time limit: ${Math.round(task.timeoutMs / 1000)} s; report partial progress before it runs out.\n`
    : "";

interface DelegateRun {
  actor: Actor;
  task: Task;
}

async function runDelegateTurns(
  coordinator: DelegationContext,
  run: DelegateRun,
  prompt: string,
): Promise<void> {
  const { actor, task } = run;
  let turnResult: TurnResult;
  const questionIds: string[] = [];
  let timedOut = false;
  const deadline = task.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        void interruptTask(coordinator, task.id).catch(() => {});
      }, task.timeoutMs)
    : undefined;
  try {
    do {
      turnResult = await runDelegateTurn(coordinator, run, prompt);
      answerCallQuestions(coordinator, run, questionIds, turnResult);
      prompt = actor.inbox.splice(0).join("\n");
    } while (
      prompt &&
      turnResult.status !== "cancelled" &&
      !coordinator.closing
    );
  } finally {
    clearTimeout(deadline);
    for (const questionId of [
      ...questionIds,
      ...(actor.pendingCallQuestionIds?.splice(0) ?? []),
    ])
      coordinator.settleAsk(
        questionId,
        "failed",
        t("core.taskClosed"),
        agentName(task),
      );
  }
  recordDelegateResult(coordinator, run, turnResult, timedOut);
  await finishDelegateChanges(coordinator, task, turnResult);
}

async function runDelegateTurn(
  coordinator: DelegationContext,
  { actor, task }: DelegateRun,
  prompt: string,
): Promise<TurnResult> {
  coordinator.resetTurn(actor);
  if (!task.dispatched) coordinator.log(actor, task.prompt, "user");
  task.dispatched = true;
  coordinator.saveTask(task);
  const turnResult = await coordinator.runActorTurn(actor, prompt);
  await coordinator.flush();
  if (!actor.text && turnResult.text)
    coordinator.log(actor, turnResult.text, "assistant");
  return turnResult;
}

function answerCallQuestions(
  coordinator: DelegationContext,
  { actor, task }: DelegateRun,
  questionIds: string[],
  turnResult: TurnResult,
) {
  for (const questionId of questionIds.splice(0))
    coordinator.settleAsk(
      questionId,
      turnResult.status,
      turnResult.text,
      agentName(task),
    );
  questionIds.push(...(actor.pendingCallQuestionIds?.splice(0) ?? []));
  for (const questionId of questionIds)
    coordinator.handoff(questionId, "running");
}

async function finishDelegateChanges(
  coordinator: DelegationContext,
  task: Task,
  turnResult: TurnResult,
) {
  if (!task.changeSet) return;
  const runActions =
    !task.isolated &&
    coordinator.executionMode?.() !== "isolated" &&
    turnResult.status === "completed" &&
    !coordinator.closing;
  task.changeSet = await coordinator.changes.finish(task.changeSet, { runActions });
}

function recordDelegateResult(
  coordinator: DelegationContext,
  { actor, task }: DelegateRun,
  turnResult: TurnResult,
  timedOut: boolean,
): void {
  task.result = turnResult.text;
  recordReviewResult(task, turnResult);
  task.state = turnResult.status;
  task.completedAt ??= new Date().toISOString();
  task.nativeId = actor.session!.id || task.nativeId;
  if (timedOut) {
    task.error = t("core.taskTimedOut", {
      seconds: Math.round(task.timeoutMs! / 1000),
    });
    recordTaskError(coordinator, actor.id, task);
  }
  actor.state = turnResult.status;
}

export function recordTaskError(coordinator: DelegationContext, actorId: string, task: Task) {
  coordinator.store.event(coordinator.conversation.id, actorId, "error", {
    version: 2,
    message: task.error!,
    state: task.state,
    engine: task.engine,
    projectId: task.rootId,
  });
}

function recordDelegateFailure(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
  error: unknown,
): void {
  if (actor.state === "cancelling" && !task.dispatched) {
    task.state = actor.state = "cancelled";
    return;
  }
  const loginError = authenticationError(
    error,
    task.engine,
    coordinator.engineProfile(task.engine).name,
  );
  task.error = errorMessage(loginError || error);
  task.awaitingAuthentication = !!loginError && !task.dispatched;
  task.state = task.awaitingAuthentication
    ? "waiting"
    : error instanceof OutcomeUnknownError
      ? "unknown"
      : "failed";
  actor.state = task.state;
  recordTaskError(coordinator, actor.id, task);
  coordinator.saveTask(task);
  if (loginError) coordinator.requestLogin(task.engine);
}

async function finalizeDelegateTask(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
): Promise<void> {
  await coordinator.flush();
  await closeDelegateSession(coordinator, actor, task);
  await escalate(
    coordinator,
    task,
    evaluateTaskOutcome(coordinator, task, false),
  );
  actor.busy = undefined;
  coordinator.saveTask(task);
  const reviewed =
    task.review &&
    coordinator.tasks.find(
      (candidate) => candidate.id === task.review!.reviewTarget,
    );
  if (reviewed) evaluateTaskOutcome(coordinator, reviewed);
  report(coordinator, task);
  if (needsIndependentReview(coordinator, task))
    void requestReview(coordinator, { taskId: task.id }).catch((error) => {
      coordinator.notice = errorMessage(error);
      coordinator.notify();
    });
  void startQueuedTasks(coordinator);
}

async function closeDelegateSession(
  coordinator: DelegationContext,
  actor: Actor,
  task: Task,
) {
  if (
    task.changeSet &&
    !task.changeSet.resultCommit &&
    !task.awaitingAuthentication
  )
    task.changeSet = await coordinator.changes
      .finish(task.changeSet, { runActions: false })
      .catch(() => task.changeSet!);
  if (task.dispatched && actor.session) {
    task.model = actor.session.capabilities.selectedModel ?? task.model;
    task.effort = actor.session.capabilities.effort ?? task.effort;
  }
  await actor.session?.close().catch(() => {});
  coordinator.activity.delete(actor.id);
  coordinator.endNativeAgents(actor, true);
}

function needsIndependentReview(coordinator: DelegationContext, task: Task) {
  if (!coordinator.reviewDeliveries || hasReplacementTask(coordinator, task)) return false;
  if (!task.editing || task.state !== "completed") return false;
  return !!task.changeSet?.resultCommit && !!task.changeSet.patch?.trim();
}
