import { randomUUID } from "node:crypto";
import { pauseGoal as pausedGoal } from "../domain/goal";
import { learningModes, type LearningMode } from "../domain/models/types";
import {
  isEngine,
  providerEngine,
  type AccountEngineId,
  type Conversation,
  type EngineId,
  type Workspace,
} from "../domain/types";
import { t } from "../i18n/core";
import * as actorEvents from "./actor-events";
import { permittedEngines, sessionAvailabilityWithoutAccount, workspaceAvailability } from "./availability";
import type { Coordinator } from "./coordinator";
import * as delegation from "./delegation";
import { exactModelKey, rememberedModelSettings } from "./model-succession";
import { TaskList } from "./task-list";

export type InitialConversation = Pick<Conversation, "engine" | "mode" | "model" | "effort" | "ultracode">;

export const sameAgentEngine = (engines: EngineId[], engine: EngineId) =>
  engines.find(candidate => providerEngine(candidate) === providerEngine(engine));

export function permittedSameAgentEngine(coordinator: Coordinator) {
  const available = coordinator.availableEngines();
  if (available.includes(coordinator.conversation.engine)) return undefined;
  return sameAgentEngine(available, coordinator.conversation.engine);
}

export function claimSavedConversation(
  coordinator: Coordinator,
  conversationId: string,
  workspace: Workspace,
): Conversation {
  coordinator.store.claim(conversationId);
  try {
    const saved = coordinator.store.conversation(conversationId);
    if (!saved) throw new Error(t("core.conversationNotFound"));
    if (saved.workspace.id !== workspace.id)
      throw new Error(t("core.conversationOtherWorkspace"));
    return { ...saved, workspace };
  } catch (error) {
    coordinator.store.release(conversationId);
    throw error;
  }
}

export function loadPreferences(coordinator: Coordinator) {
  const { store } = coordinator;
  const delegationDefault = store.preference("delegation");
  if (delegationDefault && isEngine(delegationDefault)) coordinator.delegation = delegationDefault;
  coordinator.autoDelegate = store.preference("autoDelegate") !== "0";
  coordinator.reviewDeliveries = store.preference("reviewDeliveries") !== "0";
  const learning = store.preference("routingLearning") as LearningMode;
  if (learningModes.includes(learning)) coordinator.routingLearning = learning;
  coordinator.autoEscalate = store.preference("autoEscalate") !== "0";
}

function startingEngine(coordinator: Coordinator, workspaceId: string): EngineId {
  const preferred = coordinator.store.preference("engine");
  const last =
    preferred && isEngine(preferred) && Object.hasOwn(coordinator.adapters, preferred)
      ? preferred
      : "codex";
  const offered = permittedEngines(coordinator.store, workspaceId, coordinator.enabledEngines());
  return offered.includes(last) ? last : sameAgentEngine(offered, last) ?? offered[0] ?? last;
}

export function newConversation(
  coordinator: Coordinator,
  workspace: Workspace,
  initial?: InitialConversation,
): Conversation {
  const engine = startingEngine(coordinator, workspace.id);
  const mode = coordinator.store.preference("mode");
  const id = randomUUID();
  const remembered = rememberedModelSettings(coordinator.store, engine);
  const exactModel = initial ? coordinator.olderChoice(initial.engine, initial.model) : remembered.exactModel;
  if (exactModel) coordinator.store.setPreference(exactModelKey(id), exactModel);
  return {
    id,
    workspace,
    title: t("core.newConversation"),
    engine,
    mode: mode === "goal" || mode === "plan" ? mode : "auto",
    ...remembered.settings,
    ...initial,
    generation: 0,
    createdAt: new Date().toISOString(),
  };
}

export function restoreConversation(
  coordinator: Coordinator,
  delegationContext: delegation.DelegationContext,
) {
  const { id } = coordinator.conversation;
  if (coordinator.conversation.mode === "code") coordinator.conversation.mode = "auto";
  if (coordinator.conversation.goal)
    coordinator.conversation.goal = pausedGoal(coordinator.conversation.goal);
  const { tasks, rewritten } = coordinator.store.recover(id);
  coordinator.taskList = new TaskList(tasks, rewritten);
  delegation.reevaluateReviewedTasks(delegationContext);
  const isPrincipalRunning = coordinator.store.operation(`principal:${id}`)?.status === "running";
  restorePrincipal(coordinator, isPrincipalRunning);
  restoreSavedUsage(coordinator);
  restoreConversationPreferences(coordinator);
  if (isPrincipalRunning) {
    coordinator.main.state = "unknown";
    coordinator.notice = t("core.previousTurnInterrupted");
  }
  coordinator.store.saveConversation(coordinator.conversation);
  for (const task of coordinator.tasks)
    if (task.awaitingAuthentication && !task.dispatched)
      coordinator.requestLogin(task.engine);
}

function restorePrincipal(coordinator: Coordinator, isPrincipalRunning: boolean) {
  const replacement = isPrincipalRunning ? undefined : permittedSameAgentEngine(coordinator);
  const previousEngine = coordinator.conversation.engine;
  if (replacement)
    coordinator.conversation = { ...coordinator.conversation, engine: replacement, generation: coordinator.conversation.generation + 1 };
  coordinator.main = coordinator.newMain(coordinator.conversation.engine, coordinator.conversation.generation);
  coordinator.actors.set(coordinator.main.id, coordinator.main);
  if (replacement) recordEngineReplacement(coordinator, previousEngine);
}

function restoreConversationPreferences(coordinator: Coordinator) {
  const { id } = coordinator.conversation;
  coordinator.mcpSources = JSON.parse(coordinator.store.preference(`conversation-mcp-sources:${id}`) || "[]");
  coordinator.plan = coordinator.store.preference(`plan:${id}`) || "";
  coordinator.queuedMessages = JSON.parse(coordinator.store.preference(`queue:${id}`) || "[]");
  coordinator.queuePaused = coordinator.queuedMessages.length > 0;
}

function recordEngineReplacement(coordinator: Coordinator, previousEngine: EngineId) {
  const { conversation, main } = coordinator;
  coordinator.store.saveConversationSettings(conversation, {}, {
    actorId: main.id,
    event: { from: previousEngine, to: conversation.engine, generation: conversation.generation },
  });
}

function restoreSavedUsage(coordinator: Coordinator) {
  const { id, workspace } = coordinator.conversation;
  const activeSession = coordinator.store.native(id, `principal:${workspace.activeRootId}`, coordinator.main.engine);
  const restored = actorEvents.restoreUsage(coordinator.store.latestUsageRecords(id), coordinator.main, activeSession?.id);
  coordinator.usageStreams = restored.usageStreams;
  for (const [actorId, usage] of restored.usageByActor) {
    coordinator.usage.set(actorId, usage);
    coordinator.usageChanges.mark(actorId);
  }
}

export async function leaveRemovedAccount(coordinator: Coordinator, account: AccountEngineId) {
  forgetAccountAvailability(coordinator, account);
  if (coordinator.delegation === account) coordinator.delegation = providerEngine(account);
  if (coordinator.conversation.engine !== account) return;
  const previous = coordinator.main;
  await coordinator.closePrincipalSession(previous);
  coordinator.actors.delete(previous.id);
  coordinator.conversation = {
    ...coordinator.conversation,
    engine: providerEngine(account),
    generation: coordinator.conversation.generation + 1,
  };
  coordinator.main = coordinator.newMain(coordinator.conversation.engine, coordinator.conversation.generation);
  coordinator.main.inbox.push(...previous.inbox);
  coordinator.main.pendingReports = previous.pendingReports;
  coordinator.actors.set(coordinator.main.id, coordinator.main);
  recordEngineReplacement(coordinator, account);
  coordinator.notify();
}

function forgetAccountAvailability(coordinator: Coordinator, account: AccountEngineId) {
  const { availability, workspace } = coordinator.conversation;
  if (!availability) return;
  coordinator.conversation = {
    ...coordinator.conversation,
    availability: sessionAvailabilityWithoutAccount(
      availability,
      workspaceAvailability(coordinator.store, workspace.id),
      account,
    ),
  };
}
