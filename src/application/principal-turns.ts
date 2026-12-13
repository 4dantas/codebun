import { createHash, randomUUID } from "node:crypto";
import { t, variants } from "../i18n/core";
import { beginReply, finishReply } from "./reply-metrics";
import type { Actor } from "./actor";
import { authenticationError } from "./authentication";
import {
  continueGoalPrompt,
  goalInstructions,
  pauseGoal as pausedGoal,
  resumeGoal as resumedGoal,
  startGoal,
} from "../domain/goal";
import type { GoalTurnsContext } from "./goal-turns";
import { errorMessage, OutcomeUnknownError, type QueuedMessage, type TurnResult } from "../domain/types";
import { activeRoot } from "../domain/workspace";

function saveQueue(coordinator: GoalTurnsContext): void {
  coordinator.store.setPreference(
    `queue:${coordinator.conversation.id}`,
    JSON.stringify(coordinator.queuedMessages),
  );
  coordinator.notify();
}

export function removeQueuedMessage(
  coordinator: GoalTurnsContext,
  messageId: string,
): QueuedMessage | undefined {
  const message = dequeue(coordinator, messageId);
  if (message?.questionId) coordinator.settleAsk(message.questionId, "cancelled");
  return message;
}

function dequeue(coordinator: GoalTurnsContext, messageId: string): QueuedMessage | undefined {
  const message = coordinator.queuedMessages.find((queuedMessage) => queuedMessage.id === messageId);
  coordinator.queuedMessages = coordinator.queuedMessages.filter((queuedMessage) => queuedMessage.id !== messageId);
  saveQueue(coordinator);
  return message;
}

export async function submitMessage(
  coordinator: GoalTurnsContext,
  text: string,
  editable?: Pick<QueuedMessage, "draft" | "attachments" | "questionId">,
): Promise<boolean> {
  if (coordinator.closing || coordinator.switching) throw new Error(t("core.waitSwitch"));
  if (coordinator.main.busy || coordinator.queuedMessages.length) {
    coordinator.queuedMessages.push({ id: randomUUID(), text, ...editable });
    saveQueue(coordinator);
    if (!coordinator.main.busy && coordinator.main.state !== "unknown") await resumeQueue(coordinator);
    return true;
  }
  return send(coordinator, text, false, editable?.questionId);
}

export async function steer(
  coordinator: GoalTurnsContext,
  text: string,
): Promise<boolean> {
  const actor = coordinator.main;
  const session = actor.session;
  if (!(
    actor.busy &&
    actor.state === "running" &&
    session?.steer &&
    !hasChangedWorkspaceRoots(coordinator, actor) &&
    !coordinator.closing &&
    !coordinator.switching
  ))
    return submitMessage(coordinator, text);
  const delivered = session.steer(text);
  coordinator.closeSegment(actor);
  const displayedMessageId = coordinator.store.addMessage(
    coordinator.conversation.id,
    actor.id,
    "user",
    text,
    actor.engine,
  );
  coordinator.notify();
  try {
    await delivered;
  } catch (error) {
    if (error instanceof OutcomeUnknownError) {
      coordinator.notice = errorMessage(error);
      coordinator.notify();
      return true;
    }
    coordinator.queuedMessages.unshift({ id: randomUUID(), text, displayedMessageId });
    saveQueue(coordinator);
    if (!coordinator.main.busy && !coordinator.queuePaused && coordinator.main.state !== "unknown")
      await resumeQueue(coordinator);
  }
  return true;
}

export async function sendNow(
  coordinator: GoalTurnsContext,
  messageId: string,
): Promise<void> {
  const prioritizedMessage = coordinator.queuedMessages.find((message) => message.id === messageId);
  if (!prioritizedMessage) throw new Error(t("core.alreadySent"));
  coordinator.queuedMessages = [
    prioritizedMessage,
    ...coordinator.queuedMessages.filter((message) => message.id !== messageId),
  ];
  saveQueue(coordinator);
  if (coordinator.main.busy) await coordinator.stopMain();
  await resumeQueue(coordinator);
}

export async function resumeQueue(coordinator: GoalTurnsContext): Promise<void> {
  if (coordinator.main.busy || coordinator.closing || coordinator.switching) return;
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeQueue"));
  coordinator.queuePaused = false;
  const nextMessage = coordinator.queuedMessages[0];
  if (!nextMessage) return;
  dequeue(coordinator, nextMessage.id);
  if (
    !(await send(coordinator, nextMessage.text, false, nextMessage.questionId, nextMessage.displayedMessageId)) &&
    coordinator.main.state !== "unknown"
  ) {
    const alreadyReportedToAttendant = !!nextMessage.questionId && !!coordinator.attendant && !coordinator.handoffs.has(nextMessage.questionId);
    if (!alreadyReportedToAttendant) coordinator.queuedMessages.unshift(nextMessage);
    coordinator.queuePaused = true;
    saveQueue(coordinator);
  }
}

const goalReminder =
  "CodeBun Goal mode is active: the objective, steps and rules you already received still apply (get_goal returns the current state).";

const goalContextPreference = (coordinator: GoalTurnsContext, actor: Actor) =>
  `goal-context:${coordinator.conversation.id}:${actor.engine}:${actor.session!.id}`;

function prepareGoalInstructions(coordinator: GoalTurnsContext, actor: Actor) {
  const instructions = goalInstructions(
    coordinator.conversation.mode === "goal" ? coordinator.conversation.goal : undefined,
  );
  const session = actor.session!;
  const digest = createHash("sha256").update(instructions).digest("hex");
  const savedDigest =
    actor.goalContext?.session === session
      ? actor.goalContext.digest
      : session.id
        ? coordinator.store.preference(goalContextPreference(coordinator, actor))
        : undefined;
  return {
    text: !instructions ? "" : savedDigest === digest ? goalReminder : instructions,
    remember() {
      if (!instructions) return;
      actor.goalContext = { session, digest };
      if (session.id && savedDigest !== digest)
        coordinator.store.setPreference(goalContextPreference(coordinator, actor), digest);
    },
  };
}

function beginGoal(coordinator: GoalTurnsContext, text: string): void {
  const goal = coordinator.conversation.goal;
  coordinator.conversation.goal =
    !goal || goal.status === "complete" ? startGoal(text, new Date()) : resumedGoal(goal);
  coordinator.store.saveConversation(coordinator.conversation);
}

export async function send(
  coordinator: GoalTurnsContext,
  text: string,
  isNativeCommand = false,
  questionId?: string,
  displayedMessageId?: number,
): Promise<boolean> {
  if (coordinator.restoring) throw new Error(t("core.processRunning"));
  if (coordinator.switching || coordinator.closing) throw new Error(t("core.waitSwitch"));
  if (coordinator.main.busy) throw new Error(t("core.agentBusy"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeRun"));
  const principal = coordinator.main;
  const refusal = coordinator.refusal(principal.engine);
  if (refusal) {
    await coordinator.closePrincipalSession(principal);
    pauseAndSaveGoal(coordinator);
    coordinator.notice = refusal;
    coordinator.log(principal, coordinator.notice);
    return false;
  }

  coordinator.queuePaused = false;
  if (!isNativeCommand && coordinator.planProposal) coordinator.planProposal = undefined;
  if (coordinator.conversation.mode === "goal" && !isNativeCommand) beginGoal(coordinator, text);
  const messageId = recordPrincipalPrompt(coordinator, principal, text, questionId, displayedMessageId);
  coordinator.resetTurn(principal);
  principal.state = "starting";
  coordinator.notice = t("activity.connecting");
  coordinator.notify();

  const batch = { prompt: text, isNativeCommand, questionId, messageId, didReceiveTurnResult: false };
  const run = runPrincipalTurns(coordinator, principal, batch);
  principal.busy = run;
  await run;
  return batch.didReceiveTurnResult;
}

function recordPrincipalPrompt(
  coordinator: GoalTurnsContext,
  principal: Actor,
  text: string,
  questionId: string | undefined,
  displayedMessageId: number | undefined,
): number {
  const messageId =
    displayedMessageId ??
    coordinator.store.addMessage(
      coordinator.conversation.id,
      principal.id,
      "user",
      text,
      principal.engine,
    );
  if (variants("core.newConversation").includes(coordinator.conversation.title)) {
    coordinator.conversation.title = (
      questionId ? text.slice(text.indexOf("\n") + 1) : text
    ).replace(/\s+/g, " ").trim().slice(0, 70);
    coordinator.store.saveConversation(coordinator.conversation);
  }
  return messageId;
}

async function checkpointPrincipalRepositories(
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

interface PrincipalPrompt {
  prompt: string;
  isNativeCommand: boolean;
  questionId: string | undefined;
  messageId: number;
}

function hasChangedWorkspaceRoots(coordinator: GoalTurnsContext, principal: Actor) {
  const previous = principal.sessionRoots;
  if (!previous) return false;
  const available = coordinator.conversation.workspace.folders.filter((folder) => folder.available);
  return available.length !== previous.length || available.some((folder, index) => folder.path !== previous[index]);
}

async function preparePrincipalSession(coordinator: GoalTurnsContext, principal: Actor, questionId?: string) {
  if (principal.session && hasChangedWorkspaceRoots(coordinator, principal))
    await coordinator.closePrincipalSession(principal);
  if (!principal.session) {
    const requestedModel = coordinator.requestedModel();
    const openedSettings = await coordinator.open(
      principal,
      coordinator.conversation.mode,
      requestedModel,
      undefined,
      { ...coordinator.conversation, allowSavedFallback: coordinator.unconfirmed },
    );
    if (principal.state === "cancelling" || coordinator.queuePaused || coordinator.closing || coordinator.switching) {
      await coordinator.closePrincipalSession(principal);
      settleInterruptedTurn(coordinator, principal, questionId);
      return false;
    }
    rememberOpenedModel(coordinator, principal, requestedModel, openedSettings);
  }
  if (principal.state === "cancelling") {
    settleInterruptedTurn(coordinator, principal, questionId);
    return false;
  }
  return true;
}

async function runPrincipalTurns(
  coordinator: GoalTurnsContext,
  principal: Actor,
  batch: PrincipalPrompt & { didReceiveTurnResult: boolean },
): Promise<void> {
  let { prompt, isNativeCommand, questionId } = batch;
  const { messageId } = batch;
  const firstCheckpoint = checkpointPrincipalRepositories(coordinator, messageId).then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  );
  try {
    const root = activeRoot(coordinator.conversation.workspace);
    let isFirstTurn = true;
    let consecutiveTurnsWithoutWork = 0;
    do {
      if (!isFirstTurn && coordinator.queuePaused) break;
      if (!await preparePrincipalSession(coordinator, principal, questionId)) return;
      const turnContext = preparePrincipalTurn(coordinator, principal, { prompt, isNativeCommand, questionId, messageId });
      if (coordinator.closing) throw new Error(t("core.sessionClosing"));
      if (isFirstTurn) {
        const checkpointResult = await firstCheckpoint;
        if (checkpointResult.error) throw checkpointResult.error;
      } else await checkpointPrincipalRepositories(coordinator, messageId);
      if (coordinator.closing) throw new Error(t("core.sessionClosing"));
      if (principal.state === "cancelling" || coordinator.queuePaused) {
        settleInterruptedTurn(coordinator, principal, questionId, true);
        break;
      }
      const delivery = preparePrincipalDelivery(coordinator, principal, turnContext.promptPrefix, prompt, isNativeCommand);
      beginReply(principal, coordinator.lastRow());
      const turnResult = await coordinator.runActorTurn(principal, delivery.prompt);
      await coordinator.flush();
      const keptPromptContext = rememberDeliveredContext(coordinator, principal, delivery, turnResult, isNativeCommand);
      batch.didReceiveTurnResult = true;
      if (!isNativeCommand && keptPromptContext) principal.needsHandoff = false;
      const didWork = settlePrincipalResult(coordinator, principal, root, turnContext, turnResult, questionId, isNativeCommand);
      await finishReply(coordinator, principal, turnResult.status === "cancelled");
      consecutiveTurnsWithoutWork = didWork ? 0 : consecutiveTurnsWithoutWork + 1;

      if (turnResult.status === "cancelled" || coordinator.closing || coordinator.switching) break;
      isFirstTurn = false;
      const queuedMessage = !coordinator.queuePaused && coordinator.queuedMessages[0];
      questionId = queuedMessage ? queuedMessage.questionId : undefined;
      if (queuedMessage) {
        dequeue(coordinator, queuedMessage.id);
        prompt = queuedMessage.text;
        isNativeCommand = false;
        if (queuedMessage.displayedMessageId === undefined) coordinator.log(principal, prompt, "user");
        if (coordinator.conversation.mode === "goal") beginGoal(coordinator, prompt);
        consecutiveTurnsWithoutWork = 0;
        continue;
      }
      if (
        isNativeCommand ||
        coordinator.conversation.mode !== "goal" ||
        coordinator.conversation.goal?.status !== "active"
      ) break;
      const reply = (principal.text || turnResult.text || "").trim();
      if (!didWork && (reply.includes("?") || consecutiveTurnsWithoutWork >= 2)) {
        pauseAndSaveGoal(coordinator);
        coordinator.notice = t("core.goalAwaitingInput");
        coordinator.notify();
        break;
      }
      prompt = continueGoalPrompt;
      await new Promise((resolve) => setTimeout(resolve, 20));
    } while (!coordinator.closing && !coordinator.switching);
  } catch (error) {
    if (principal.state === "cancelling") settleInterruptedTurn(coordinator, principal, questionId);
    else await recordPrincipalFailure(coordinator, principal, questionId, error);
  } finally {
    await firstCheckpoint;
    await coordinator.flush();
    await finishReply(coordinator, principal, true);
    principal.busy = undefined;
    coordinator.activity.delete(principal.id);
    coordinator.endNativeAgents(principal);
    coordinator.notify();
  }
}

function rememberOpenedModel(
  coordinator: GoalTurnsContext,
  principal: Actor,
  requestedModel: string | undefined,
  openedSettings: Awaited<ReturnType<GoalTurnsContext["open"]>>,
): void {
  const selectedModel = principal.session!.capabilities.selectedModel ?? openedSettings.model;
  if (
    selectedModel !== coordinator.conversation.model ||
    openedSettings.effort !== coordinator.conversation.effort ||
    !!openedSettings.ultracode !== !!coordinator.conversation.ultracode
  ) {
    coordinator.conversation = {
      ...coordinator.conversation,
      model: selectedModel,
      effort: openedSettings.effort,
      ultracode: !!openedSettings.ultracode,
    };
    coordinator.remember(!requestedModel || openedSettings.model !== requestedModel);
  }
}

function pauseAndSaveGoal(coordinator: GoalTurnsContext): void {
  if (!coordinator.conversation.goal) return;
  coordinator.conversation.goal = pausedGoal(coordinator.conversation.goal);
  coordinator.store.saveConversation(coordinator.conversation);
}

function settleInterruptedTurn(
  coordinator: GoalTurnsContext,
  principal: Actor,
  questionId?: string,
  saveOperationFirst = false,
): void {
  principal.state = "idle";
  coordinator.notice = t("core.turnInterrupted");
  if (questionId && !saveOperationFirst) coordinator.settleAsk(questionId, "cancelled");
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, { status: "settled" });
  if (questionId && saveOperationFirst) coordinator.settleAsk(questionId, "cancelled");
}

function preparePrincipalTurn(
  coordinator: GoalTurnsContext,
  principal: Actor,
  { messageId, isNativeCommand, questionId }: PrincipalPrompt,
) {
  if (!isNativeCommand) coordinator.refreshDelegationUsage();
  coordinator.resetTurn(principal);
  const taskCountBeforeTurn = coordinator.tasks.length;
  const goalStepsBeforeTurn = JSON.stringify(coordinator.conversation.goal?.steps ?? null);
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
    principal.needsHandoff && !isNativeCommand
      ? coordinator.context(principal, principal.handoffAfter ?? 0, messageId) + "\n\n"
      : "";
  const inbox = principal.inbox.splice(0).join("\n");
  const orchestrationPolicy = coordinator.orchestration();
  const orchestration = principal.orchestration === orchestrationPolicy ? "" : orchestrationPolicy + "\n";
  principal.orchestration = orchestrationPolicy;
  return { taskCountBeforeTurn, goalStepsBeforeTurn, rowBeforeQuestion, promptPrefix: orchestration + handoff + inbox };
}

function preparePrincipalDelivery(
  coordinator: GoalTurnsContext,
  principal: Actor,
  promptPrefix: string,
  prompt: string,
  isNativeCommand: boolean,
) {
  const sessionInstructions = isNativeCommand ? undefined : coordinator.sessionInstructions(principal);
  const goalInstructions = isNativeCommand ? undefined : prepareGoalInstructions(coordinator, principal);
  const compactionsBeforeTurn = principal.compactions ?? 0;
  return {
    prompt: isNativeCommand
      ? prompt
      : goalInstructions!.text + "\n" + sessionInstructions!.text + promptPrefix + "\n" + prompt,
    sessionInstructions,
    goalInstructions,
    compactionsBeforeTurn,
  };
}

function rememberDeliveredContext(
  coordinator: GoalTurnsContext,
  principal: Actor,
  delivery: ReturnType<typeof preparePrincipalDelivery>,
  turnResult: TurnResult,
  isNativeCommand: boolean,
): boolean {
  const keptPromptContext =
    turnResult.status === "completed" && (principal.compactions ?? 0) === delivery.compactionsBeforeTurn;
  if (delivery.sessionInstructions && keptPromptContext)
    coordinator.rememberSessionInstructions(principal, delivery.sessionInstructions);
  if (keptPromptContext) delivery.goalInstructions?.remember();
  if (isNativeCommand && turnResult.status === "completed") clearNativePromptContext(coordinator, principal);
  return keptPromptContext;
}

function clearNativePromptContext(coordinator: GoalTurnsContext, principal: Actor): void {
  principal.conversationContext = undefined;
  const conversationPreference = `conversation-context:${coordinator.conversation.id}:${principal.engine}:${principal.session!.id}`;
  if (principal.session!.id && coordinator.store.preference(conversationPreference) !== undefined)
    coordinator.store.setPreference(conversationPreference, "");
  principal.goalContext = undefined;
  if (principal.session!.id && coordinator.store.preference(goalContextPreference(coordinator, principal)))
    coordinator.store.setPreference(goalContextPreference(coordinator, principal), "");
}

function settlePrincipalResult(
  coordinator: GoalTurnsContext,
  principal: Actor,
  root: ReturnType<typeof activeRoot>,
  turnContext: ReturnType<typeof preparePrincipalTurn>,
  turnResult: TurnResult,
  questionId: string | undefined,
  isNativeCommand: boolean,
): boolean {
  if (!principal.text && turnResult.text)
    coordinator.log(principal, turnResult.text, "assistant");
  const didWork =
    coordinator.turnHadSignal ||
    coordinator.tasks.length > turnContext.taskCountBeforeTurn ||
    JSON.stringify(coordinator.conversation.goal?.steps ?? null) !== turnContext.goalStepsBeforeTurn;
  if (questionId)
    coordinator.settleAsk(
      questionId,
      turnResult.status,
      coordinator.said(principal, turnContext.rowBeforeQuestion).at(-1) ?? turnResult.text,
    );
  savePrincipalNativeSession(coordinator, principal, root);
  if (coordinator.conversation.mode === "goal" && !isNativeCommand && coordinator.conversation.goal) {
    coordinator.conversation.goal.turns++;
    if (turnResult.status === "cancelled")
      coordinator.conversation.goal = pausedGoal(coordinator.conversation.goal);
    coordinator.store.saveConversation(coordinator.conversation);
  }
  principal.state = "idle";
  coordinator.notice =
    turnResult.status === "cancelled"
      ? t("core.turnInterrupted")
      : coordinator.conversation.goal?.status === "complete" && coordinator.conversation.mode === "goal"
        ? t("core.goalComplete")
        : t("state.idle");
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
    status: "settled",
    engine: principal.engine,
    nativeId: principal.session!.id,
  });
  if (turnResult.status === "cancelled") coordinator.queuePaused = true;
  return didWork;
}

function savePrincipalNativeSession(
  coordinator: GoalTurnsContext,
  principal: Actor,
  root: ReturnType<typeof activeRoot>,
): void {
  const latestMessageId = coordinator.store.messages(coordinator.conversation.id, 1)[0]?.id || 0;
  if (principal.session!.id)
    coordinator.store.saveNative(
      coordinator.conversation.id,
      `principal:${root.id}`,
      principal.engine,
      principal.session!.id,
      root.path,
      principal.needsHandoff ? (principal.handoffAfter ?? 0) : latestMessageId,
    );
}

async function recordPrincipalFailure(
  coordinator: GoalTurnsContext,
  principal: Actor,
  questionId: string | undefined,
  error: unknown,
): Promise<void> {
  coordinator.queuePaused = true;
  pauseAndSaveGoal(coordinator);
  const loginError = authenticationError(error, principal.engine, coordinator.engineProfile(principal.engine).name);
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
    coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
      status: "settled-error",
      message,
    });
}
