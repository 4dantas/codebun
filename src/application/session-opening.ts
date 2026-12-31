import { t } from "../i18n/core";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { SessionContextReaders } from "../ports/session-context";
import type { Actor } from "./actor";
import { btwInstructions } from "./btw";
import { automaticModel } from "./model-succession";
import { modelsKey } from "./models";
import type { CoordinatorStore } from "../ports/persistence";
import type { SessionTools } from "../ports/session-tools";
import type { BridgeConfig, CodebunInvocation, Capabilities, Conversation, EngineAdapter, EngineId, EventData, EventSink, Message, Mode, ModelOption, RootFolder, RunSettings, SessionOptions, Task } from "../domain/types";
import { openAdapterSession, type OpeningAttempt } from "./adapter-session";
import { buildSessionOptions } from "./session-options";
import { type ContextOptions } from "./conversation-handoff";

export { sessionInstructions, rememberSessionInstructions } from "./session-instructions";
export { type ContextOptions, conversationContext } from "./conversation-handoff";

export interface SessionSettings extends RunSettings {
  validateCatalogue?: (capabilities: Capabilities) => void;
  allowSavedFallback?: boolean;
  succeeds?: string;
  exactModel?: string;
}

export function catalogueOf(capabilities: Capabilities): ModelOption[] {
  return (
    capabilities.modelOptions ??
    capabilities.models.map((id) => ({ id, name: id, efforts: [] }))
  );
}

export interface SessionInstructions {
  text: string;
  digest: string;
  record: boolean;
}

export interface SessionOpeningContext {
  readonly readers: SessionContextReaders;
  readonly engineProfile: EngineProfileLookup;
  readonly store: CoordinatorStore;
  readonly conversation: Conversation;
  readonly tasks: Task[];
  readonly attendant: Actor | undefined;
  identity: (actor: Actor) => NonNullable<Message["sender"]>;
  readonly maxDepth: number;
  cachedModels: (engine: EngineId) => ModelOption[];
  offeredModels: (engine: EngineId) => ModelOption[];
  succeedingModel: () => string | undefined;
  allowedModels: (engine: EngineId) => string[] | undefined;
  orchestration: (mode?: Mode) => string;
  executionMode?: (role?: "principal" | "delegate") => "standard" | "isolated" | "auto";
  readonly hasTaskBrowser?: boolean;
  canUseAutopilot?: (actor: Actor) => boolean;
  canControlComputer?: (actor: Actor) => boolean;
  readonly bridgeFor: ((actor: Actor) => BridgeConfig) | undefined;
  readonly codebunInvocation: CodebunInvocation | undefined;
  readonly mcpSources: string[];
  readonly sessionTools: SessionTools;
  readonly adapters: Record<EngineId, EngineAdapter>;
  sink: (actor: Actor) => EventSink;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
  ) => void;
  unconfirmed: boolean;
  readonly plan: string;
}

export interface SessionTarget {
  model?: string;
  rootId?: string;
  settings?: SessionSettings;
}

export async function open(
  coordinator: SessionOpeningContext,
  actor: Actor,
  mode: Mode,
  {
    model: requestedModel,
    rootId = coordinator.conversation.workspace.activeRootId,
    settings: requestedSettings = actor.task ? { effort: actor.task.effort } : coordinator.conversation,
  }: SessionTarget = {},
): Promise<SessionOptions> {
  const choice = chooseModel(coordinator, actor, { model: requestedModel, settings: requestedSettings });
  const { model, settings, allowedModels } = choice;
  const root = coordinator.conversation.workspace.folders.find((folder) => folder.id === rootId);
  if (!root?.available) throw new Error(t("core.folderUnavailable"));
  const isolated = actor.task?.isolated || coordinator.executionMode?.() === "isolated";
  const reviewDirectory = isolated ? requireReviewDirectory(coordinator, actor) : undefined;
  const cwd = reviewDirectory || actor.task?.changeSet?.executionRoot || root.path;
  actor.metrics = {
    projectId: root.id,
    cwd,
    origin: root.path,
    model,
    effort: settings.effort,
  };
  const isCall = actor === coordinator.attendant;
  const isPrincipal = actor.depth === 0 && !isCall;
  if (isPrincipal)
    actor.attemptedSuccessor = attemptedSuccessor(coordinator, actor, { model, settings });
  const request = { mode, cwd, model, settings, isCall, isPrincipal, rootId, allowedModels };
  return isolated
    ? openIsolatedSession(coordinator, actor, root, request)
    : openLocalSession(coordinator, actor, root, request);
}

function chooseModel(
  coordinator: SessionOpeningContext,
  actor: Actor,
  { model, settings }: { model: string | undefined; settings: SessionSettings },
) {
  model ??= automaticModel(coordinator.store, coordinator.offeredModels(actor.engine));
  const allowedModels = coordinator.allowedModels(actor.engine);
  if (allowedModels && !(model && allowedModels.includes(model))) {
    model = allowedModels[0];
    settings = { allowSavedFallback: settings.allowSavedFallback };
  }
  return { model, settings, allowedModels };
}

function requireReviewDirectory(coordinator: SessionOpeningContext, actor: Actor) {
  const subject = actor.task?.review?.reviewTarget;
  if (!subject || subject === "local") return;
  const directory = coordinator.tasks.find((task) => task.id === subject)?.changeSet?.worktree;
  if (!directory) throw new Error(t("core.folderUnavailable"));
  return directory;
}

function attemptedSuccessor(
  coordinator: SessionOpeningContext,
  actor: Actor,
  { model, settings }: { model: string | undefined; settings: SessionSettings },
) {
  return actor.engine === coordinator.conversation.engine
    ? coordinator.succeedingModel()
    : settings.succeeds && model;
}

export interface SessionOpeningRequest {
  mode: Mode;
  cwd: string;
  model: string | undefined;
  settings: SessionSettings;
  isCall: boolean;
  isPrincipal: boolean;
  rootId: string;
  allowedModels: string[] | undefined;
}

function isReadOnlySession(actor: Actor) {
  if (actor.sideQuestion) return true;
  return !!actor.task && !actor.task.changeSet && !actor.task.sshDirectory;
}

async function openIsolatedSession(
  coordinator: SessionOpeningContext,
  actor: Actor,
  root: RootFolder,
  { mode, cwd, model, settings, isPrincipal, allowedModels }: SessionOpeningRequest,
): Promise<SessionOptions> {
  const options: SessionOptions = {
    actorId: actor.id, cwd, originCwd: root.path, roots: [cwd], mode,
    requireIsolation: true, readOnly: isReadOnlySession(actor),
    model, effort: settings.effort, instructions: actor.sideQuestion ? btwInstructions : "",
  };
  actor.session = await openAdapterSession(coordinator, actor, {
    adapter: coordinator.adapters[actor.engine], options,
    model, settings: { ...settings, allowSavedFallback: false }, isPrincipal, allowedModels,
  });
  offerCachedCatalogue(coordinator, actor, allowedModels);
  actor.managedMcpNames = [];
  actor.sessionHasComputerControl = false;
  actor.sessionHasAutopilot = false;
  actor.sessionRoots = options.roots;
  actor.handoffAfter = 0;
  if (isPrincipal) coordinator.unconfirmed = false;
  return options;
}

function offerCachedCatalogue(
  coordinator: SessionOpeningContext,
  actor: Actor,
  allowedModels: string[] | undefined,
) {
  const catalogue = coordinator.cachedModels(actor.engine)
    .filter((option) => !allowedModels || allowedModels.includes(option.id));
  if (!catalogue.length) return;
  actor.session!.capabilities.modelOptions = catalogue;
  actor.session!.capabilities.models = catalogue.map((option) => option.id);
}

async function openLocalSession(
  coordinator: SessionOpeningContext,
  actor: Actor,
  root: RootFolder,
  request: SessionOpeningRequest,
): Promise<SessionOptions> {
  const { mode, model, settings, isPrincipal, rootId, allowedModels } = request;
  const savedSession = coordinator.store.native(
    coordinator.conversation.id,
    isPrincipal ? `principal:${rootId}` : actor.id,
    actor.engine,
  );
  if (isPrincipal) actor.orchestration = coordinator.orchestration(mode);
  const { options, managed } = await buildSessionOptions(coordinator, actor, root, { ...request, savedSession });
  await prepareSessionTools(coordinator, actor, options);
  const adapter = coordinator.adapters[actor.engine];
  if (!adapter)
    throw new Error(t("plugins.notConnected", { name: coordinator.engineProfile(actor.engine).name }));
  const probe = await adapter.probe();
  actor.session = await openAdapterSession(coordinator, actor, { adapter, options, model, settings, isPrincipal, allowedModels });
  rememberSessionReach(actor, options, managed);
  saveSessionCatalogue(coordinator, actor);
  settings.validateCatalogue?.(actor.session.capabilities);
  if (isPrincipal) {
    coordinator.unconfirmed = false;
    actor.handoffAfter =
      options.resume && actor.session.id === options.resume ? savedSession!.cursor : 0;
  }
  recordOpenedMetrics(actor, options);
  recordSession(coordinator, actor, actor.metrics!.nativeId ?? "", probe);
  return options;
}

async function prepareSessionTools(
  coordinator: SessionOpeningContext,
  actor: Actor,
  options: SessionOptions,
) {
  for (const preparer of coordinator.sessionTools) {
    if (!actor.sideQuestion || preparer.preparesSideQuestions)
      await preparer.prepare(options, actor.engine);
  }
}

function rememberSessionReach(
  actor: Actor,
  options: SessionOptions,
  managed: NonNullable<SessionOptions["mcp"]>,
) {
  actor.sessionRoots = options.roots;
  actor.sessionHasAutopilot = options.bridge?.env.CODEBUN_CONTROL_AUTOPILOT === "1";
  actor.sessionHasComputerControl = options.bridge?.env.CODEBUN_CONTROL_COMPUTER === "1";
  actor.managedMcpNames = Object.keys(managed).filter((name) => managed[name] === options.mcp?.[name]);
}

function recordOpenedMetrics(actor: Actor, options: SessionOptions) {
  const metrics = actor.metrics!;
  const session = actor.session!;
  metrics.model = session.capabilities.selectedModel ?? options.model;
  metrics.effort = session.capabilities.effort ?? options.effort;
  metrics.nativeId = session.id || metrics.nativeId;
}

export interface AdapterAttempt extends OpeningAttempt {
  adapter: EngineAdapter;
  options: SessionOptions;
}

function saveSessionCatalogue(coordinator: SessionOpeningContext, actor: Actor): void {
  const cataloguePreference = modelsKey(actor.engine);
  const savedCatalogue = coordinator.store.preference(cataloguePreference);
  const capabilities = actor.session!.capabilities;
  const catalogue =
    capabilities.modelOptions ??
    (savedCatalogue ? undefined : catalogueOf(capabilities));
  if (catalogue?.length) {
    const serializedCatalogue = JSON.stringify(catalogue);
    if (serializedCatalogue !== savedCatalogue)
      coordinator.store.setPreference(cataloguePreference, serializedCatalogue);
  }
}

export function recordSession(
  coordinator: SessionOpeningContext,
  actor: Actor,
  id: string,
  probe?: EventData["session"]["probe"],
): void {
  coordinator.store.event(coordinator.conversation.id, actor.id, "session", {
    version: 2,
    engine: actor.engine,
    id,
    capabilities: actor.session?.capabilities,
    probe,
    cwd: actor.metrics?.cwd,
    origin: actor.metrics?.origin,
    projectId: actor.metrics?.projectId,
  });
}

export interface ContextRange {
  after?: number;
  exclude?: number;
  options?: ContextOptions;
}
