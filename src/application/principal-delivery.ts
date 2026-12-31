import { t } from "../i18n/core";
import { beginReply } from "./reply-metrics";
import type { Actor } from "./actor";
import type { GoalTurnsContext } from "./goal-turns";
import { type TurnResult } from "../domain/types";
import { type PrincipalRun, checkpointPrincipalRepositories, type PrincipalPrompt } from "./principal-run";
import { settleInterruptedTurn } from "./principal-settlement";
import { screenPrompt } from "./screen-prompts";
import { prepareGoalInstructions, clearNativePromptContext } from "./principal-goal";

export interface DeliveredTurn {
  turnContext: ReturnType<typeof preparePrincipalTurn>;
  delivery: ReturnType<typeof preparePrincipalDelivery>;
  turnResult: TurnResult;
}

export async function deliverPrincipalTurn(
  coordinator: GoalTurnsContext,
  run: PrincipalRun,
): Promise<DeliveredTurn | undefined> {
  const { principal, batch } = run;
  const turnContext = preparePrincipalTurn(coordinator, principal, batch);
  if (coordinator.closing) throw new Error(t("core.sessionClosing"));
  await awaitCheckpoint(coordinator, run);
  if (coordinator.closing) throw new Error(t("core.sessionClosing"));
  if (principal.state === "cancelling" || coordinator.queuePaused) {
    settleInterruptedTurn(coordinator, principal, batch.questionId, true);
    return;
  }
  const delivery = preparePrincipalDelivery(coordinator, principal, {
    promptPrefix: turnContext.promptPrefix,
    prompt: screenPrompt(coordinator, batch.prompt, batch.screenMentions),
    isNativeCommand: batch.isNativeCommand,
  });
  beginReply(principal, coordinator.lastRow());
  run.hasUnsettledTurn = true;
  const turnResult = await coordinator.runActorTurn(principal, delivery.prompt);
  await coordinator.flush();
  return { turnContext, delivery, turnResult };
}

async function awaitCheckpoint(coordinator: GoalTurnsContext, run: PrincipalRun) {
  if (!run.isFirstTurn) {
    await checkpointPrincipalRepositories(coordinator, run.batch.messageId);
    return;
  }
  const checkpointResult = await run.firstCheckpoint;
  if (checkpointResult.error) throw checkpointResult.error;
}

export function preparePrincipalTurn(
  coordinator: GoalTurnsContext,
  principal: Actor,
  { messageId, isNativeCommand, questionId }: PrincipalPrompt,
) {
  if (!isNativeCommand) coordinator.refreshDelegationUsage();
  coordinator.resetTurn(principal);
  const taskCountBeforeTurn = coordinator.tasks.length;
  const goalStepsBeforeTurn = JSON.stringify(
    coordinator.conversation.goal?.steps ?? null,
  );
  coordinator.turnHadSignal = false;
  principal.state = "running";
  coordinator.notice = t("state.running");
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
    status: "running",
    actorId: principal.id,
    engine: principal.engine,
    nativeId: principal.session!.id,
  });
  coordinator.notify();
  const rowBeforeQuestion = questionId ? coordinator.lastRow() : 0;
  if (questionId) coordinator.handoff(questionId, "running");
  const handoff =
    (principal.needsHandoff || principal.session?.isStateless) &&
    !isNativeCommand
      ? coordinator.context(principal, principal.handoffAfter ?? 0, messageId, { pendingReports: principal.pendingReports }) +
        "\n\n"
      : "";
  const inbox = principal.inbox.splice(0).join("\n");
  principal.pendingReports = undefined;
  const orchestrationPolicy = coordinator.orchestration();
  const orchestration =
    principal.session?.isStateless ||
    principal.orchestration === orchestrationPolicy
      ? ""
      : orchestrationPolicy + "\n";
  principal.orchestration = orchestrationPolicy;
  return {
    taskCountBeforeTurn,
    goalStepsBeforeTurn,
    rowBeforeQuestion,
    promptPrefix: orchestration + handoff + inbox,
  };
}

function preparePrincipalDelivery(
  coordinator: GoalTurnsContext,
  principal: Actor,
  { promptPrefix, prompt, isNativeCommand }: {
    promptPrefix: string;
    prompt: string;
    isNativeCommand: boolean;
  },
) {
  const sessionInstructions = isNativeCommand
    ? undefined
    : coordinator.sessionInstructions(principal);
  const goalInstructions = isNativeCommand
    ? undefined
    : prepareGoalInstructions(coordinator, principal);
  const compactionsBeforeTurn = principal.compactions ?? 0;
  return {
    prompt: isNativeCommand
      ? prompt
      : goalInstructions!.text +
        "\n" +
        sessionInstructions!.text +
        promptPrefix +
        "\n" +
        prompt,
    sessionInstructions,
    goalInstructions,
    compactionsBeforeTurn,
  };
}

export function rememberDeliveredContext(
  coordinator: GoalTurnsContext,
  principal: Actor,
  { delivery, turnResult, isNativeCommand }: {
    delivery: ReturnType<typeof preparePrincipalDelivery>;
    turnResult: TurnResult;
    isNativeCommand: boolean;
  },
): boolean {
  const keptPromptContext =
    turnResult.status === "completed" &&
    (principal.compactions ?? 0) === delivery.compactionsBeforeTurn;
  if (delivery.sessionInstructions && keptPromptContext)
    coordinator.rememberSessionInstructions(
      principal,
      delivery.sessionInstructions,
    );
  if (keptPromptContext) delivery.goalInstructions?.remember();
  if (isNativeCommand && turnResult.status === "completed")
    clearNativePromptContext(coordinator, principal);
  return keptPromptContext;
}
