import { recordPerformance } from "./performance";
import { t } from "../i18n/core";
import { finishReply } from "./reply-metrics";
import type { Actor } from "./actor";
import { authenticationError } from "./authentication";
import { pauseGoalAndCancelChecks } from "./goal-verification";
import type { GoalTurnsContext } from "./goal-turns";
import { errorMessage, OutcomeUnknownError, type TurnResult } from "../domain/types";
import { activeRoot } from "../domain/workspace";
import { type PrincipalRun, runningGoal } from "./principal-run";
import { type DeliveredTurn, rememberDeliveredContext, preparePrincipalTurn } from "./principal-delivery";
import { pauseAndSaveGoal } from "./principal-goal";

export async function concludePrincipalTurn(
  coordinator: GoalTurnsContext,
  run: PrincipalRun,
  { turnContext, delivery, turnResult }: DeliveredTurn,
): Promise<boolean> {
  const { principal, batch, root } = run;
  const { isNativeCommand, questionId } = batch;
  const keptPromptContext = rememberDeliveredContext(coordinator, principal, {
    delivery,
    turnResult,
    isNativeCommand,
  });
  batch.didReceiveTurnResult = true;
  batch.unansweredQueuedMessage = undefined;
  if (!isNativeCommand && keptPromptContext) principal.needsHandoff = false;
  const settledGoal = runningGoal(coordinator, batch);
  if (settledGoal) settledGoal.turns++;
  run.hasUnsettledTurn = false;
  const didWork = settlePrincipalResult(coordinator, principal, {
    root,
    turnContext,
    turnResult,
    questionId,
    isNativeCommand,
  });
  await finishReply(
    coordinator,
    principal,
    turnResult.status === "cancelled" ? "interrupted" : "completed",
  );
  if (settledGoal && turnResult.status === "completed")
    recordPerformance(coordinator, {
      projectId: root.id,
      kind: "goal",
      automatic: run.isAutomatic,
      progressed: didWork || settledGoal.status !== "active",
    });
  run.consecutiveTurnsWithoutWork = didWork ? 0 : run.consecutiveTurnsWithoutWork + 1;
  return didWork;
}

export function settleInterruptedTurn(
  coordinator: GoalTurnsContext,
  principal: Actor,
  questionId?: string,
  saveOperationFirst = false,
): void {
  principal.state = "idle";
  coordinator.notice = t("core.turnInterrupted");
  if (questionId && !saveOperationFirst)
    coordinator.settleAsk(questionId, "cancelled");
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
    status: "settled",
  });
  if (questionId && saveOperationFirst)
    coordinator.settleAsk(questionId, "cancelled");
}

interface PrincipalResult {
  root: ReturnType<typeof activeRoot>;
  turnContext: ReturnType<typeof preparePrincipalTurn>;
  turnResult: TurnResult;
  questionId: string | undefined;
  isNativeCommand: boolean;
}

function settlePrincipalResult(
  coordinator: GoalTurnsContext,
  principal: Actor,
  { root, turnContext, turnResult, questionId, isNativeCommand }: PrincipalResult,
): boolean {
  if (!principal.text && turnResult.text)
    coordinator.log(principal, turnResult.text, "assistant");
  const didWork = didTurnWork(coordinator, turnContext);
  if (questionId)
    coordinator.settleAsk(
      questionId,
      turnResult.status,
      coordinator.said(principal, turnContext.rowBeforeQuestion).at(-1) ??
        turnResult.text,
    );
  savePrincipalNativeSession(coordinator, principal, root);
  saveGoalAfterTurn(coordinator, turnResult, isNativeCommand);
  principal.state = "idle";
  coordinator.notice = turnEndNotice(coordinator, turnResult);
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
    status: "settled",
    engine: principal.engine,
    nativeId: principal.session!.id,
  });
  if (turnResult.status === "cancelled") coordinator.queuePaused = true;
  return didWork;
}

function didTurnWork(
  coordinator: GoalTurnsContext,
  { taskCountBeforeTurn, goalStepsBeforeTurn }: PrincipalResult["turnContext"],
) {
  return coordinator.turnHadSignal ||
    coordinator.tasks.length > taskCountBeforeTurn ||
    JSON.stringify(coordinator.conversation.goal?.steps ?? null) !== goalStepsBeforeTurn;
}

function saveGoalAfterTurn(
  coordinator: GoalTurnsContext,
  turnResult: TurnResult,
  isNativeCommand: boolean,
) {
  const { mode, goal } = coordinator.conversation;
  if (mode !== "goal" || isNativeCommand || !goal) return;
  if (turnResult.status === "cancelled")
    coordinator.conversation.goal = pauseGoalAndCancelChecks(goal);
  coordinator.store.saveConversation(coordinator.conversation);
}

function turnEndNotice(coordinator: GoalTurnsContext, turnResult: TurnResult) {
  if (turnResult.status === "cancelled") return t("core.turnInterrupted");
  const { mode, goal } = coordinator.conversation;
  return goal?.status === "complete" && mode === "goal"
    ? t("core.goalComplete")
    : t("state.idle");
}

function savePrincipalNativeSession(
  coordinator: GoalTurnsContext,
  principal: Actor,
  root: ReturnType<typeof activeRoot>,
): void {
  const latestMessageId =
    coordinator.store.messages(coordinator.conversation.id, 1)[0]?.id || 0;
  if (principal.session!.id)
    coordinator.store.saveNative(
      coordinator.conversation.id,
      `principal:${root.id}`,
      {
        engine: principal.engine,
        nativeId: principal.session!.id,
        cwd: root.path,
        cursor: principal.needsHandoff ? (principal.handoffAfter ?? 0) : latestMessageId,
      },
    );
}

export async function recordPrincipalFailure(
  coordinator: GoalTurnsContext,
  principal: Actor,
  questionId: string | undefined,
  error: unknown,
): Promise<void> {
  coordinator.queuePaused = true;
  const loginError = authenticationError(
    error,
    principal.engine,
    coordinator.engineProfile(principal.engine).name,
  );
  if (loginError)
    coordinator.requestLogin(principal.engine, {
      engine: principal.engine,
      mode: coordinator.conversation.mode,
      model: coordinator.requestedModel(),
      effort: coordinator.conversation.effort,
      ultracode: coordinator.conversation.ultracode,
      rootId: coordinator.conversation.workspace.activeRootId,
      ...(coordinator.unconfirmed ? { allowSavedFallback: true } : {}),
    });
  let failure = loginError || error;
  principal.state = error instanceof OutcomeUnknownError ? "unknown" : "idle";
  if (principal.state !== "unknown") {
    try {
      await coordinator.closePrincipalSession(principal);
    } catch (closeError) {
      failure = closeError;
    }
  }
  const message = errorMessage(failure);
  pauseAndSaveGoal(coordinator, message);
  if (questionId) coordinator.settleAsk(questionId, "failed", message);
  coordinator.notice = message;
  coordinator.log(principal, message);
  coordinator.store.event(coordinator.conversation.id, principal.id, "error", {
    version: 2,
    engine: principal.engine,
    projectId: principal.metrics?.projectId,
    message,
    state: principal.state,
  });
  if (principal.state !== "unknown")
    coordinator.store.saveOperation(
      `principal:${coordinator.conversation.id}`,
      {
        status: "settled-error",
        message,
      },
    );
}
