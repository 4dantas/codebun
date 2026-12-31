import { exactModelKey, successionNote } from "./model-succession";
import { pauseGoalAndCancelChecks } from "./goal-verification";
import {
  errorMessage,
  OutcomeUnknownError,
  settledStates,
  type Conversation,
  type EngineId,
  type Mode,
  type PlanProposal,
  type SessionOptions,
  type Task,
} from "../domain/types";
import { t } from "../i18n/core";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { CoordinatorStore, PrincipalSwitchRecord } from "../ports/persistence";
import type { Actor } from "./actor";
import { requiresAuthentication, type LoginConnection } from "./authentication";
import type { SessionSettings, SessionTarget } from "./session-opening";

type ModelSettings = Pick<SessionOptions, "model" | "effort" | "ultracode">;
type SwitchConnection = "eager" | "on-send";

export interface SwitchRequest {
  engine: EngineId;
  mode?: Mode;
  model?: string;
  rootId?: string;
  settings?: SessionSettings;
  connection?: SwitchConnection;
}

interface CandidatePromotion {
  mode: Mode;
  model: string | undefined;
  rootId: string;
  used: ModelSettings;
  settings: SessionSettings;
  connection: SwitchConnection;
}

type SwitchDestination = Pick<LoginConnection, "engine" | "mode" | "model" | "rootId">;

export interface PrincipalSwitchingContext {
  conversation: Conversation;
  main: Actor;
  queuePaused: boolean;
  notice: string;
  switching: boolean;
  switchTarget?: Pick<LoginConnection, "engine" | "mode" | "model" | "effort" | "ultracode">;
  unclosedCandidate?: Actor;
  planProposal?: PlanProposal;
  readonly store: Pick<CoordinatorStore, "saveConversation" | "native" | "setPreference">;
  readonly engineProfile: EngineProfileLookup;
  readonly tasks: Task[];
  readonly actors: Map<string, Actor>;
  readonly reviews: Map<string, string>;
  readonly restoring: boolean;
  readonly closing: boolean;
  readonly unconfirmed: boolean;
  notify: () => void;
  createMainActor: (engine: EngineId, generation: number) => Actor;
  readRememberedSettings: (engine: EngineId) => SessionSettings & { model?: string };
  olderChoice: (engine: EngineId, model: string | undefined) => string | undefined;
  listEnabledEngines: () => EngineId[];
  interruptTask: (taskId: string) => Promise<void>;
  endNativeAgents: (actor: Actor, all?: boolean) => void;
  denyPending: (actor: Actor) => void;
  requestedModel: () => string | undefined;
  succeedingModel: () => string | undefined;
  log: (actor: Actor, text: string) => void;
  availableEngines: () => EngineId[];
  stopMain: (options?: { keepTasks?: boolean }) => Promise<void>;
  closePrincipalSession: (actor: Actor) => Promise<void>;
  open: (
    actor: Actor,
    mode: Mode,
    target: SessionTarget,
  ) => Promise<SessionOptions>;
  requestLogin: (engine: EngineId, connection: LoginConnection) => void;
  remember: (automatic: boolean, conversation: Conversation, principalSwitch: PrincipalSwitchRecord) => void;
}

export async function stopMain(
  coordinator: PrincipalSwitchingContext,
  options?: { keepTasks?: boolean },
): Promise<void> {
  coordinator.queuePaused = true;
  coordinator.notify();
  const actor = coordinator.main;
  if (coordinator.conversation.goal?.status === "active") {
    coordinator.conversation.goal = pauseGoalAndCancelChecks(coordinator.conversation.goal);
    coordinator.store.saveConversation(coordinator.conversation);
    coordinator.notify();
  }
  if (!options?.keepTasks) {
    const liveTasks = coordinator.tasks.filter((task) => !settledStates.includes(task.state));
    await Promise.allSettled(liveTasks.map((task) => coordinator.interruptTask(task.id)));
    coordinator.endNativeAgents(actor);
  }
  if (!actor.busy) return;
  coordinator.denyPending(actor);
  actor.state = "cancelling";
  coordinator.notify();
  try {
    if (actor.session) await actor.session.interrupt();
    await actor.busy;
  } catch (error) {
    actor.state = "unknown";
    coordinator.notice = errorMessage(error);
    coordinator.notify();
    throw error;
  }
}

export async function closePrincipalSession(coordinator: PrincipalSwitchingContext, actor: Actor): Promise<void> {
  try {
    await actor.session?.close();
  } catch (error) {
    actor.state = "unknown";
    throw error;
  }
  coordinator.endNativeAgents(actor, true);
  actor.session = undefined;
  actor.needsHandoff = true;
}

function prepareSwitch(
  coordinator: PrincipalSwitchingContext,
  { engine, model, settings }: SwitchRequest,
  mode: Mode,
) {
  if (coordinator.restoring) throw new Error(t("core.processRunning"));
  if (coordinator.switching || coordinator.closing)
    throw new Error(t("core.switchInProgress"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeSwitch"));
  const sameEngine = engine === coordinator.conversation.engine;
  if (model === undefined && settings === undefined) {
    const saved = sameEngine
      ? {
          ...coordinator.conversation,
          model: coordinator.requestedModel(),
          succeeds: coordinator.succeedingModel() && coordinator.conversation.model,
        }
      : coordinator.readRememberedSettings(engine);
    model = saved.model;
    settings = { ...saved, allowSavedFallback: coordinator.unconfirmed || !sameEngine };
  }
  settings ??= {};
  if (
    model !== undefined &&
    !Object.hasOwn(settings, "exactModel") &&
    !(sameEngine && model === coordinator.requestedModel())
  )
    settings = { ...settings, exactModel: coordinator.olderChoice(engine, model) };
  if (
    engine !== coordinator.conversation.engine &&
    coordinator.listEnabledEngines().includes(engine) &&
    !coordinator.availableEngines().includes(engine)
  )
    throw new Error(t("core.agentUnavailable", { name: coordinator.engineProfile(engine).name }));
  coordinator.switching = true;
  coordinator.switchTarget = {
    engine,
    mode,
    model,
    effort: settings.effort,
    ultracode: settings.ultracode,
  };
  coordinator.notice = t("core.preparingHandoff");
  coordinator.notify();
  return { model, settings };
}

function requestSwitchLogin(
  coordinator: PrincipalSwitchingContext,
  error: unknown,
  destination: SwitchDestination,
  settings: SessionSettings,
) {
  if (requiresAuthentication(error, destination.engine))
    coordinator.requestLogin(destination.engine, {
      ...destination,
      effort: settings.effort,
      ultracode: settings.ultracode,
      ...(settings.allowSavedFallback ? { allowSavedFallback: true } : {}),
    });
}

export async function switchPrincipal(
  coordinator: PrincipalSwitchingContext,
  request: SwitchRequest,
): Promise<void> {
  const {
    engine,
    mode = coordinator.conversation.mode,
    rootId = coordinator.conversation.workspace.activeRootId,
    connection = "eager",
  } = request;
  const { model, settings } = prepareSwitch(coordinator, request, mode);
  const previous = coordinator.main;
  const candidate = coordinator.createMainActor(engine, coordinator.conversation.generation + 1);
  coordinator.actors.set(candidate.id, candidate);
  try {
    if (previous.busy) await coordinator.stopMain({ keepTasks: true });
    if (previous.state === "unknown")
      throw new Error(t("core.previousShutdownUnconfirmed"));
    let used: ModelSettings = {
      model,
      effort: settings.effort,
      ultracode: settings.ultracode,
    };
    if (connection === "eager") {
      const saved = coordinator.store.native(
        coordinator.conversation.id,
        `principal:${rootId}`,
        engine,
      );
      if (previous.engine === engine && saved && saved.id === previous.session?.id)
        await coordinator.closePrincipalSession(previous);
      if (coordinator.closing) throw new Error(t("core.sessionClosing"));
      coordinator.notice = t("core.connectingNew");
      coordinator.notify();
      used = await coordinator.open(candidate, mode, { model, rootId, settings });
    }
    if (coordinator.closing) throw new Error(t("core.sessionClosing"));
    await coordinator.closePrincipalSession(previous);
    promoteCandidate(coordinator, candidate, { mode, model, rootId, used, settings, connection });
  } catch (error) {
    requestSwitchLogin(coordinator, error, { engine, mode, model, rootId }, settings);
    const failure = await discardCandidate(coordinator, candidate, error);
    coordinator.notice = t("core.switchFailed", { error: errorMessage(failure) });
    throw failure;
  } finally {
    coordinator.switching = false;
    coordinator.switchTarget = undefined;
    coordinator.notify();
  }
}

function promoteCandidate(
  coordinator: PrincipalSwitchingContext,
  candidate: Actor,
  { mode, model, rootId, used, settings, connection }: CandidatePromotion,
) {
  const previous = coordinator.main;
  const { engine } = candidate;
  const conversation: Conversation = {
    ...coordinator.conversation,
    engine,
    mode,
    model:
      candidate.session?.capabilities.selectedModel ||
      (connection === "on-send" ? coordinator.conversation.model : used.model),
    effort: used.effort,
    ultracode: used.ultracode ?? false,
    ...(mode !== "goal" && coordinator.conversation.goal
      ? { goal: pauseGoalAndCancelChecks(coordinator.conversation.goal) }
      : {}),
    generation: candidate.generation,
    workspace: { ...coordinator.conversation.workspace, activeRootId: rootId },
  };
  const { succeeds } = settings;
  const note = successionNote(model, succeeds, conversation.model);
  const isAutomatic = !model || !used.model || ![model, succeeds].includes(used.model);
  if (Object.hasOwn(settings, "exactModel"))
    coordinator.store.setPreference(
      exactModelKey(conversation.id),
      settings.exactModel ?? "",
    );
  coordinator.remember(isAutomatic, conversation, {
    actorId: candidate.id,
    event: { from: previous.engine, to: engine, generation: candidate.generation },
  });
  candidate.inbox.push(...previous.inbox);
  candidate.pendingReports = previous.pendingReports;
  coordinator.actors.delete(previous.id);
  coordinator.main = candidate;
  coordinator.conversation = conversation;
  if (note) coordinator.log(candidate, note);
  coordinator.notice =
    connection === "eager"
      ? t("core.engineReady", { engine })
      : t("core.modeSelected", {
          mode: mode === "goal" ? "Goal" : mode === "plan" ? "Plan" : "Auto",
        });
  coordinator.reviews.clear();
  if (mode !== "plan") coordinator.planProposal = undefined;
}

async function discardCandidate(
  coordinator: PrincipalSwitchingContext,
  candidate: Actor,
  error: unknown,
): Promise<unknown> {
  try {
    await coordinator.closePrincipalSession(candidate);
    coordinator.actors.delete(candidate.id);
    return error;
  } catch (closeError) {
    coordinator.main.state = "unknown";
    coordinator.unclosedCandidate = candidate;
    return new OutcomeUnknownError(errorMessage(error) + "\n" + errorMessage(closeError));
  }
}
