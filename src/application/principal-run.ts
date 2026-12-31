import { ensureGoalBridge } from "./goal-bridge";
import { indexMentions } from "../domain/message-mentions";
import { applyGoalBudget, exhaustedLimit, limitReachedNotice } from "./goal-verification";
import { t } from "../i18n/core";
import { finishReply, type ReplyEnding } from "./reply-metrics";
import type { Actor } from "./actor";
import { continueGoalPrompt } from "../domain/goal";
import type { GoalTurnsContext } from "./goal-turns";
import { type GoalState, type QueuedMessage, type TurnResult } from "../domain/types";
import { activeRoot } from "../domain/workspace";
import { type ScreenMentions, screenMentions } from "./screen-prompts";
import { settleInterruptedTurn, recordPrincipalFailure, concludePrincipalTurn } from "./principal-settlement";
import { deliverPrincipalTurn } from "./principal-delivery";
import { pauseAndSaveGoal, beginGoal } from "./principal-goal";
import { preparePrincipalSession } from "./principal-session";
import { takeQueuedMessageForDelivery } from "./principal-queue";

export async function checkpointPrincipalRepositories(
  coordinator: GoalTurnsContext,
  messageId: number,
): Promise<void> {
  if (coordinator.conversation.mode === "plan") return;
  const repositories = new Set(
    coordinator.conversation.workspace.folders
      .filter((root) => root.available && root.repository)
      .map((root) => root.repository!),
  );
  const checkpointResults = await Promise.allSettled(
    [...repositories].map(async (repository) => {
      const checkpoint = await coordinator.changes.createCheckpoint(
        repository,
        coordinator.conversation.id,
      );
      coordinator.store.setPreference(
        `checkpoint-message:${coordinator.conversation.id}:${repository}:${checkpoint.ref}`,
        String(messageId),
      );
    }),
  );
  for (const checkpointResult of checkpointResults)
    if (checkpointResult.status === "rejected") throw checkpointResult.reason;
}

export interface PrincipalPrompt {
  prompt: string;
  isNativeCommand: boolean;
  questionId: string | undefined;
  messageId: number;
}

export interface PrincipalBatch extends PrincipalPrompt {
  screenMentions: ScreenMentions;
  didReceiveTurnResult: boolean;
  unansweredQueuedMessage?: QueuedMessage;
}

export async function runPrincipalTurns(
  coordinator: GoalTurnsContext,
  principal: Actor,
  batch: PrincipalBatch,
): Promise<void> {
  const firstCheckpoint = checkpointPrincipalRepositories(coordinator, batch.messageId).then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  );
  let run: PrincipalRun | undefined;
  let unfinishedReplyEnding: ReplyEnding = "interrupted";
  try {
    run = {
      principal,
      batch,
      root: activeRoot(coordinator.conversation.workspace),
      firstCheckpoint,
      isFirstTurn: true,
      consecutiveTurnsWithoutWork: 0,
      isAutomatic: false,
      hasUnsettledTurn: false,
    };
    while (
      await runPrincipalTurn(coordinator, run) &&
      !coordinator.closing &&
      !coordinator.switching
    );
  } catch (error) {
    if (principal.state === "cancelling")
      settleInterruptedTurn(coordinator, principal, batch.questionId);
    else {
      unfinishedReplyEnding = "failed";
      const goal = runningGoal(coordinator, batch);
      if (goal && run?.hasUnsettledTurn) goal.turns++;
      await recordPrincipalFailure(coordinator, principal, batch.questionId, error);
    }
  } finally {
    await firstCheckpoint;
    await coordinator.flush();
    await finishReply(coordinator, principal, unfinishedReplyEnding);
    principal.busy = undefined;
    principal.queuedTurn = undefined;
    coordinator.activity.delete(principal.id);
    coordinator.endNativeAgents(principal);
    coordinator.notify();
  }
}

export interface PrincipalRun {
  principal: Actor;
  batch: PrincipalBatch;
  root: ReturnType<typeof activeRoot>;
  firstCheckpoint: Promise<{ error: unknown }>;
  isFirstTurn: boolean;
  consecutiveTurnsWithoutWork: number;
  isAutomatic: boolean;
  hasUnsettledTurn: boolean;
}

export function runningGoal(coordinator: GoalTurnsContext, { isNativeCommand }: PrincipalPrompt) {
  const { mode, goal } = coordinator.conversation;
  return mode === "goal" && !isNativeCommand ? goal : undefined;
}

function isRunOver(coordinator: GoalTurnsContext, turnResult: TurnResult) {
  return turnResult.status === "cancelled" || coordinator.closing || coordinator.switching;
}

async function runPrincipalTurn(coordinator: GoalTurnsContext, run: PrincipalRun): Promise<boolean> {
  if (!run.isFirstTurn && coordinator.queuePaused) return false;
  const isReady = await readyPrincipal(coordinator, run);
  const delivered = isReady ? await deliverPrincipalTurn(coordinator, run) : undefined;
  if (!delivered) return false;
  const didWork = await concludePrincipalTurn(coordinator, run, delivered);
  if (isRunOver(coordinator, delivered.turnResult)) return false;
  run.isFirstTurn = false;
  const queuedMessage = !coordinator.queuePaused && coordinator.queuedMessages[0];
  run.batch.questionId = queuedMessage ? queuedMessage.questionId : undefined;
  if (queuedMessage) {
    continueWithQueuedMessage(coordinator, run, queuedMessage);
    return true;
  }
  return continueGoal(coordinator, run, { didWork, turnResult: delivered.turnResult });
}

function stopForGoal(coordinator: GoalTurnsContext, principal: Actor, notice: string) {
  coordinator.notice = notice;
  pauseAndSaveGoal(coordinator, coordinator.notice);
  coordinator.queuePaused = true;
  principal.state = "idle";
}

async function readyPrincipal(coordinator: GoalTurnsContext, run: PrincipalRun): Promise<boolean> {
  const { principal } = run;
  const goal = runningGoal(coordinator, run.batch);
  if (goal && isGoalOutOfBudget(coordinator, principal, goal)) return false;
  const prepare = () => preparePrincipalSession(coordinator, principal);
  if (!await prepare()) {
    settleInterruptedTurn(coordinator, principal, run.batch.questionId);
    return false;
  }
  const needsBridge = goal && goal.status === "active" &&
    (!run.isAutomatic || run.consecutiveTurnsWithoutWork);
  return !needsBridge || bridgeGoal(coordinator, run, prepare);
}

function isGoalOutOfBudget(coordinator: GoalTurnsContext, principal: Actor, goal: GoalState) {
  if (goal.status !== "active") return false;
  applyGoalBudget(coordinator, goal);
  const limit = exhaustedLimit(goal);
  if (!limit) return false;
  stopForGoal(coordinator, principal, limitReachedNotice(limit));
  return true;
}

async function bridgeGoal(
  coordinator: GoalTurnsContext,
  { principal, batch }: PrincipalRun,
  prepare: () => Promise<boolean>,
): Promise<boolean> {
  const bridge = await ensureGoalBridge(coordinator, prepare);
  if (bridge === "interrupted") {
    settleInterruptedTurn(coordinator, principal, batch.questionId);
    return false;
  }
  if (bridge !== "unavailable") return true;
  stopForGoal(coordinator, principal, t("core.goalBridgeUnavailable"));
  if (batch.questionId) coordinator.settleAsk(batch.questionId, "cancelled");
  coordinator.notify();
  return false;
}

function continueWithQueuedMessage(
  coordinator: GoalTurnsContext,
  run: PrincipalRun,
  queuedMessage: QueuedMessage,
) {
  const { principal, batch } = run;
  takeQueuedMessageForDelivery(coordinator, queuedMessage);
  batch.prompt = queuedMessage.text;
  batch.screenMentions = screenMentions(queuedMessage.draft ?? batch.prompt, queuedMessage.attachments);
  const sentPrompt = indexMentions(batch.prompt, queuedMessage.draft, queuedMessage.attachments);
  batch.isNativeCommand = false;
  const displayedMessageId =
    queuedMessage.displayedMessageId ??
    coordinator.store.addMessage(
      coordinator.conversation.id,
      principal.id,
      { role: "user", content: sentPrompt, engine: principal.engine },
    );
  batch.unansweredQueuedMessage = {
    ...queuedMessage,
    displayedMessageId,
  };
  principal.queuedTurn = {};
  coordinator.notify();
  if (coordinator.conversation.mode === "goal")
    beginGoal(coordinator, sentPrompt);
  run.consecutiveTurnsWithoutWork = 0;
  run.isAutomatic = false;
}

async function continueGoal(
  coordinator: GoalTurnsContext,
  run: PrincipalRun,
  { didWork, turnResult }: { didWork: boolean; turnResult: TurnResult },
): Promise<boolean> {
  const { principal, batch } = run;
  if (runningGoal(coordinator, batch)?.status !== "active") return false;
  const reply = (principal.text || turnResult.text || "").trim();
  if (!didWork && (reply.includes("?") || run.consecutiveTurnsWithoutWork >= 2)) {
    coordinator.notice = t("core.goalAwaitingInput");
    pauseAndSaveGoal(coordinator, coordinator.notice);
    coordinator.notify();
    return false;
  }
  run.isAutomatic = true;
  batch.screenMentions = screenMentions("");
  batch.prompt = continueGoalPrompt;
  await new Promise((resolve) => setTimeout(resolve, 20));
  return true;
}
