import type { ProjectPanel } from "../ports/project-panel";
import { suggestedEditors } from "./delegation-capacity";
import type { TaskBrowsers } from "../ports/live-browser";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { t } from "../i18n/core";
import { modelFamily } from "../domain/models/family";
import { modelProfiles } from "./model-profiles";
import { selectRoute, type RouteCandidate } from "../domain/models/select";
import {
  learningModes,
  type LearningMode,
} from "../domain/models/types";
import type { DelegationRequest } from "./delegation-routing";
import type { Actor } from "./actor";
import { readAgentAccounts } from "./agent-accounts";
import { AgentUsageBoard } from "./agent-usage-board";
import * as approvals from "./approvals";
import { availabilityKey, sessionAvailabilityWithoutAccount, checkAvailability, workspaceAvailability, permittedEngines, spaceAvailability, saveSpaceAvailability } from "./availability";
import {
  actorEventsContext,
  type CoordinatorInfrastructure,
  approvalsContext,
  delegationContext,
  goalTurnsContext,
  principalSwitchingContext,
  sessionOpeningContext,
  voiceHandoffsContext,
  workspaceIntegrationContext,
} from "./coordinator-contexts";
import { checkLimits, initialLimit, limitKeys, savedLimits, type Limits } from "./limits";
import { orchestrationGuide } from "./orchestration-guide";
import { normalizeQuestions } from "../domain/questions";
import type { EditorAccess } from "../ports/editor-access";
import type { MachineInventory } from "../ports/machine-inventory";
import { readOnlyTurn } from "./read-only-turn";
import { cachedChoice, canRunWith, catalogueValidator, supportsUltracode } from "./run-settings";
import { SavedCatalogues } from "./saved-catalogues";
import { NativeAgentConversations } from "./native-agent-conversations";
import * as actorEvents from "./actor-events";
import { agentLabel, agentName } from "../domain/agent-identity";
import {
  type LoginConnection,
  type LoginRequest,
} from "./authentication";
import { type BestOfNChoice } from "./best-of-n";
import { ChangedKeys } from "../domain/changed-keys";
import type {
  ChangeIntegration,
  Checkpoint,
  CheckpointRestore,
} from "../ports/change-integration";
import * as delegation from "./delegation";
import { pauseGoal as pausedGoal } from "../domain/goal";
import * as goalTurns from "./goal-turns";
import { automaticModelKey, modelsKey, newestModel } from "./models";
import { exactModelKey, hasNewerVersion, rememberedModelSettings, succeedingModel, withKnownModels, withSucceedingModels } from "./model-succession";
import { OrderedWrites } from "./ordered-writes";
import type { CoordinatorStore, PrincipalSwitchRecord } from "../ports/persistence";
import * as principalSwitching from "./principal-switching";
import * as sessionOpening from "./session-opening";
import { TaskList } from "./task-list";
import { withTimeout } from "./timeout";
import type {
  AgentUsage,
  Availability,
  BridgeConfig,
  CodebunInvocation,
  ChangeSet,
  Conversation,
  Delegation,
  EngineAdapter,
  EngineEvent,
  EngineId,
  EventData,
  EventSink,
  GoalState,
  GoalStepStatus,
  Message,
  Mode,
  ModelOption,
  NativeAgent,
  Permission,
  PermissionAnswer,
  PlanProposal,
  Question,
  QueuedMessage,
  RunSettings,
  SessionOptions,
  Task,
  ToolStep,
  Usage,
  Workspace,
} from "../domain/types";
import {
  isEngine,
  providerEngine,
  settledStates,
  type AccountEngineId,
} from "../domain/types";
import * as voiceHandoffs from "./voice-handoffs";
import { activeRoot } from "../domain/workspace";
import * as workspaceIntegration from "./workspace-integration";
export type { Actor } from "./actor";
export const principalTranscriptRowLimit = 400;
const delegationUsageMaxAgeMs = 5 * 60 * 1000;
const readOnlyTurnTimeoutMs = 3 * 60_000;
const sameAgentEngine = (engines: EngineId[], engine: EngineId) =>
  engines.find(candidate => providerEngine(candidate) === providerEngine(engine));

export class Coordinator<S extends CoordinatorStore = CoordinatorStore> extends EventEmitter {
  static shutdownActorMs = 20000;
  revision = 0;
  conversation: Conversation;
  main!: Actor;
  taskList!: TaskList;
  get tasks() { return this.taskList.all(); }
  set tasks(tasks: Task[]) { this.taskList = new TaskList(tasks); }
  permissions: Permission[] = [];
  queuedMessages: QueuedMessage[] = [];
  queuePaused = false;
  loginRequests: LoginRequest[] = [];
  notice = t("state.idle");
  lastRecordedPromptId: number | undefined;
  delegation: Delegation = "auto";
  autoDelegate = true;
  reviewDeliveries = true;
  routingLearning: LearningMode = "shadow";
  autoEscalate = true;
  plan = "";
  switching = false;
  switchTarget?: {
    engine: EngineId;
    mode: Mode;
    model?: string;
    effort?: string;
    ultracode?: boolean;
  };
  disposeExecution?: () => void;
  closing = false;
  usage = new Map<string, Usage>();
  readonly usageChanges = new ChangedKeys();
  usageStreams: actorEvents.ActorEventsContext["usageStreams"] = new Map();
  private readonly usageBoard: AgentUsageBoard;
  get usageReports() { return this.usageBoard.reports; }
  set usageReports(reports: AgentUsage[]) { this.usageBoard.reports = reports; }
  get usageLoading() { return this.usageBoard.loading; }
  private modelRefresh?: Promise<ModelOption[]>;
  private savedCatalogues = new SavedCatalogues((engine) => this.store.preference(modelsKey(engine)));
  tools = new Map<string, ToolStep>();
  activity = new Map<string, ToolStep & { at: number }>();
  nativeAgents: NativeAgent[] = [];
  readonly nativeAgentConversations = new NativeAgentConversations();
  attendant?: Actor;
  planProposal?: PlanProposal;
  turnHadSignal = false;
  handoffs = new Map<string, { row: number; step: ToolStep }>();
  callTaskNotices = new Map<string, string>();
  actors = new Map<string, Actor>();
  unclosedCandidate?: Actor;
  decisions = new Map<string, (answer: PermissionAnswer) => void>();
  reviews = new Map<string, string>();
  readonly integrationCancellation = new AbortController();
  applying = new Set<Promise<unknown>>();
  choosingComparisonGroups = new Set<string>();
  restoring = false;
  pumping = false;
  lastTaskAt = 0;
  flushTimer?: ReturnType<typeof setTimeout>;
  unconfirmed = true;
  mcpSources: string[] = [];
  bridgeFor?: (actor: Actor) => BridgeConfig;
  codebunInvocation?: CodebunInvocation;
  maxActors: number;
  maxDepth: number;
  engineEnabled?: (engine: EngineId) => boolean;
  canRememberPrincipalDefaults?: () => boolean;
  taskBrowsers?: TaskBrowsers;
  canStartTask?: (task: Task) => boolean;
  supportsRemote?: (engine: EngineId, machineId?: string) => boolean;
  delegateTarget?: (task: Task) => string | undefined;
  executionMode?: (role?: "principal" | "delegate") => "standard" | "isolated" | "auto";
  editor?: EditorAccess;
  projectPanel?: ProjectPanel;
  machines?: MachineInventory;
  readonly changes: ChangeIntegration;
  constructor(
    readonly store: S,
    workspace: Workspace,
    readonly adapters: Record<EngineId, EngineAdapter>,
    readonly infrastructure: CoordinatorInfrastructure,
    resumeId?: string,
    maxActors?: number,
    maxDepth?: number,
    initial?: Pick<Conversation, "engine" | "mode" | "model" | "effort" | "ultracode">,
  ) {
    super();
    this.changes = infrastructure.changes;
    this.usageBoard = new AgentUsageBoard(adapters, {
      principal: () => this.main,
      workspacePath: () => activeRoot(this.conversation.workspace).path,
      notify: () => this.notify(),
    });
    const chosenLimits = savedLimits(store);
    this.maxActors = initialLimit("maxActors", maxActors, chosenLimits, "CODEBUN_MAX_AGENTS", 4);
    this.maxDepth = initialLimit("maxDepth", maxDepth, chosenLimits, "CODEBUN_MAX_DEPTH", 2);
    this.loadPreferences();
    this.conversation = resumeId
      ? this.claimSavedConversation(resumeId, workspace)
      : this.newConversation(workspace, initial);
    if (!resumeId) store.claim(this.conversation.id);
    try {
      this.restoreConversation();
    } catch (error) {
      store.release(this.conversation.id);
      throw error;
    }
  }
  private claimSavedConversation(conversationId: string, workspace: Workspace): Conversation {
    this.store.claim(conversationId);
    try {
      const saved = this.store.conversation(conversationId);
      if (!saved) throw new Error(t("core.conversationNotFound"));
      if (saved.workspace.id !== workspace.id)
        throw new Error(t("core.conversationOtherWorkspace"));
      return { ...saved, workspace };
    } catch (error) {
      this.store.release(conversationId);
      throw error;
    }
  }
  private loadPreferences() {
    const delegation = this.store.preference("delegation");
    if (delegation && isEngine(delegation)) this.delegation = delegation;
    this.autoDelegate = this.store.preference("autoDelegate") !== "0";
    this.reviewDeliveries = this.store.preference("reviewDeliveries") !== "0";
    const learning = this.store.preference("routingLearning") as LearningMode;
    if (learningModes.includes(learning)) this.routingLearning = learning;
    this.autoEscalate = this.store.preference("autoEscalate") !== "0";
  }
  private newConversation(
    workspace: Workspace,
    initial?: Pick<Conversation, "engine" | "mode" | "model" | "effort" | "ultracode">,
  ): Conversation {
    const preferred = this.store.preference("engine");
    const last =
      preferred && isEngine(preferred) && Object.hasOwn(this.adapters, preferred)
        ? preferred
        : "codex";
    const offered = permittedEngines(this.store, workspace.id, this.enabledEngines());
    const engine = offered.includes(last) ? last : sameAgentEngine(offered, last) ?? offered[0] ?? last;
    const mode = this.store.preference("mode");
    const id = randomUUID();
    const remembered = rememberedModelSettings(this.store, engine);
    const exactModel = initial ? this.olderChoice(initial.engine, initial.model) : remembered.exactModel;
    if (exactModel) this.store.setPreference(exactModelKey(id), exactModel);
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
  private restoreConversation() {
    const { id } = this.conversation;
    if (this.conversation.mode === "code") this.conversation.mode = "auto";
    if (this.conversation.goal)
      this.conversation.goal = pausedGoal(this.conversation.goal);
    const { tasks, rewritten } = this.store.recover(id);
    this.taskList = new TaskList(tasks, rewritten);
    delegation.reevaluateReviewedTasks(this.delegationContext);
    const isPrincipalRunning = this.store.operation(`principal:${id}`)?.status === "running";
    const replacement = isPrincipalRunning ? undefined : this.permittedSameAgentEngine();
    const previousEngine = this.conversation.engine;
    if (replacement)
      this.conversation = { ...this.conversation, engine: replacement, generation: this.conversation.generation + 1 };
    this.main = this.newMain(this.conversation.engine, this.conversation.generation);
    this.actors.set(this.main.id, this.main);
    if (replacement) this.recordEngineReplacement(previousEngine);
    this.restoreSavedUsage();
    this.mcpSources = JSON.parse(this.store.preference(`conversation-mcp-sources:${id}`) || "[]");
    this.plan = this.store.preference(`plan:${id}`) || "";
    this.queuedMessages = JSON.parse(this.store.preference(`queue:${id}`) || "[]");
    this.queuePaused = this.queuedMessages.length > 0;
    if (isPrincipalRunning) {
      this.main.state = "unknown";
      this.notice = t("core.previousTurnInterrupted");
    }
    this.store.saveConversation(this.conversation);
    for (const task of this.tasks)
      if (task.awaitingAuthentication && !task.dispatched)
        this.requestLogin(task.engine);
  }
  private recordEngineReplacement(previousEngine: EngineId) {
    this.store.saveConversationSettings(this.conversation, {}, {
      actorId: this.main.id,
      event: { from: previousEngine, to: this.conversation.engine, generation: this.conversation.generation },
    });
  }
  async leaveRemovedAccount(account: AccountEngineId) {
    const { availability } = this.conversation;
    if (availability)
      this.conversation = {
        ...this.conversation,
        availability: sessionAvailabilityWithoutAccount(
          availability,
          workspaceAvailability(this.store, this.conversation.workspace.id),
          account,
        ),
      };
    if (this.delegation === account) this.delegation = providerEngine(account);
    if (this.conversation.engine !== account) return;
    const previous = this.main;
    await principalSwitching.closePrincipalSession(this.principalSwitchingContext, previous);
    this.actors.delete(previous.id);
    this.conversation = {
      ...this.conversation,
      engine: providerEngine(account),
      generation: this.conversation.generation + 1,
    };
    this.main = this.newMain(this.conversation.engine, this.conversation.generation);
    this.main.inbox.push(...previous.inbox);
    this.main.pendingReports = previous.pendingReports;
    this.actors.set(this.main.id, this.main);
    this.recordEngineReplacement(account);
    this.notify();
  }
  private restoreSavedUsage() {
    const { id, workspace } = this.conversation;
    const activeSession = this.store.native(id, `principal:${workspace.activeRootId}`, this.main.engine);
    const restored = actorEvents.restoreUsage(this.store.latestUsageRecords(id), this.main, activeSession?.id);
    this.usageStreams = restored.usageStreams;
    for (const [actorId, usage] of restored.usageByActor) {
      this.usage.set(actorId, usage);
      this.usageChanges.mark(actorId);
    }
  }
  requestLogin(engine: EngineId, connection?: LoginConnection) {
    const existing = this.loginRequests.find(
      (request) => request.engine === engine,
    );
    if (existing) {
      if (connection) existing.connection = connection;
    } else
      this.loginRequests.push({
        engine,
        message: t("core.loginRequest", { engine }),
        connection,
      });
    this.notify();
  }
  dismissLogin(engine: EngineId) {
    this.loginRequests = this.loginRequests.filter(
      (request) => request.engine !== engine,
    );
    this.notify();
  }
  async completeLogin(engine: EngineId): Promise<LoginConnection | undefined> {
    const request = this.loginRequests.find(
      (request) => request.engine === engine,
    );
    const blocked = this.tasks.filter(
      (task) =>
        task.engine === engine &&
        task.awaitingAuthentication &&
        !task.dispatched,
    );
    await Promise.all(blocked.map((task) => this.actors.get(task.id)?.busy));
    this.dismissLogin(engine);
    for (const task of this.tasks.filter(
      (task) =>
        task.engine === engine &&
        task.awaitingAuthentication &&
        !task.dispatched,
    )) {
      task.awaitingAuthentication = false;
      task.error = undefined;
      task.state = "queued";
      this.actors.delete(task.id);
      this.saveTask(task);
    }
    void this.startQueuedTasks();
    return request?.connection;
  }
  private newMain(engine: EngineId, generation: number): Actor {
    return {
      id: `principal:${generation}:${randomUUID()}`,
      name: t("core.principalName"),
      engine,
      generation,
      depth: 0,
      text: "",
      inbox: [],
      state: "idle",
      needsHandoff: true,
    };
  }
  notify() {
    this.revision++;
    this.emit("change");
  }
  readOnlyTurn(
    prompt: string,
    instructions: string,
    { canReadWorkspace = false }: { canReadWorkspace?: boolean } = {},
  ) {
    const engine = this.main.engine;
    const route = selectRoute(
      { task: "quick", tier: "fast" },
      this.routeCandidates(engine).filter((candidate) => candidate.engine === engine),
    );
    return readOnlyTurn(this.adapters[engine], {
      actorId: `reading:${this.conversation.id}`,
      rootPath: activeRoot(this.conversation.workspace).path,
      model: route?.model,
      effort: route?.effort,
      instructions,
      canReadWorkspace,
    }, prompt, readOnlyTurnTimeoutMs);
  }
  proposeMemory(prompt: string, signal?: AbortSignal) {
    const route = selectRoute(
      { task: "quick", tier: "fast" },
      this.routeCandidates(this.main.engine).filter((candidate) => candidate.capacity !== "exhausted"),
    );
    const root = activeRoot(this.conversation.workspace);
    return this.infrastructure.proposeMemory(this.adapters[route?.engine ?? this.main.engine], {
      actorId: `memory:${this.conversation.id}`, cwd: root.path, originCwd: root.path,
      roots: [root.path], model: route?.model, effort: route?.effort,
    }, prompt, signal);
  }
  messages(limit = principalTranscriptRowLimit) {
    return this.store.transcript(this.conversation.id, limit);
  }
  cleanWorktrees() {
    return this.changes.cleanWorktrees();
  }
  worktreeUsage() {
    return this.changes.worktreeUsage();
  }
  saveTask(task: Task) {
    this.taskList.save(task, this.store);
    this.notify();
  }
  announce(text: string) {
    this.log(this.main, text);
  }
  log(
    actor: Actor,
    text: string,
    role: "system" | "user" | "tool" | "assistant" = "system",
    engine: EngineId = actor.engine,
    sender?: Message["sender"],
  ) {
    this.store.addMessage(
      this.conversation.id,
      actor.id,
      role,
      text,
      engine,
      sender ?? (role === "assistant" ? this.identity(actor) : undefined),
    );
    this.notify();
  }
  identity(actor: Actor): NonNullable<Message["sender"]> {
    const capabilities = actor.session?.capabilities;
    return {
      id: actor.id, name: agentName(actor.task ?? actor), engine: actor.engine,
      model: capabilities?.selectedModel ?? actor.metrics?.model ?? actor.task?.model,
      effort: capabilities?.effort ?? actor.metrics?.effort ?? actor.task?.effort,
    };
  }
  taskIdentity(task: Task): NonNullable<Message["sender"]> {
    return { id: task.id, name: agentName(task), engine: task.engine, model: task.model, effort: task.effort };
  }
  inboxMessage(sender: NonNullable<Message["sender"]>, text: string) {
    return `[${agentLabel(sender)}] (id=${sender.id}; engine=${sender.engine})\n${JSON.stringify(text)}`;
  }
  verified: delegation.DelegationContext["verified"];
  private outcomeSummary(): string {
    return delegation.outcomeSummary(this.delegationContext);
  }
  writes = new OrderedWrites((write) => this.store.tryWrite(write));
  private receiveEvent(actor: Actor, event: EngineEvent): void {
    if (event.type === "fileWrite") {
      this.emit("agentFileWrite", actorEvents.fileWrite(this.conversation.id, actor, event));
      return;
    }
    const receivedAt = performance.now();
    this.writes.run(() => actorEvents.event(this.actorEventsContext, actor, event, receivedAt), event.type === "tool" || event.type === "image");
  }
  runActorTurn(actor: Actor, prompt: string) {
    return actorEvents.runActorTurn(this.actorEventsContext, actor, prompt);
  }
  endToolActivities(actor: Actor): void {
    actorEvents.endToolActivities(this.actorEventsContext, actor);
  }
  endNativeAgents(actor: Actor, all = false): void {
    return actorEvents.endNativeAgents(this.actorEventsContext, actor, all);
  }
  flush = () => this.writes.until(() => actorEvents.flushAvailable(this.actorEventsContext));
  closeSegment(actor: Actor): void {
    return actorEvents.closeSegment(this.actorEventsContext, actor);
  }
  resetTurn(actor: Actor): void {
    return actorEvents.resetTurn(this.actorEventsContext, actor);
  }
  private remembered(engine: EngineId): sessionOpening.SessionSettings & { model?: string } {
    const { settings, exactModel } = rememberedModelSettings(this.store, engine);
    const successor = exactModel ? undefined : this.successorOf(engine, settings);
    return { ...settings, exactModel, ...(successor && { model: successor, succeeds: settings.model }) };
  }
  requestedModel() {
    const model = this.conversation.model;
    if (model === this.store.preference(automaticModelKey(this.conversation.id))) return undefined;
    return this.succeedingModel() ?? model;
  }
  succeedingModel(): string | undefined {
    const { id, engine, model } = this.conversation;
    return model === this.store.preference(exactModelKey(id)) ? undefined : this.successorOf(engine, this.conversation);
  }
  private successorOf(engine: EngineId, { model, effort, ultracode }: Pick<Conversation, "model" | "effort" | "ultracode">) {
    const successor = model && succeedingModel(this.store, this.offeredModels(engine), model);
    const allowed = this.allowedModels(engine);
    return successor && canRunWith(successor, effort, ultracode) && (!allowed || allowed.includes(successor.id))
      ? successor.id
      : undefined;
  }
  olderChoice(engine: EngineId, model: string | undefined) {
    return model && hasNewerVersion(this.offeredModels(engine), model) ? model : undefined;
  }
  remember(automatic: boolean, conversation = this.conversation, principalSwitch?: PrincipalSwitchRecord) {
    const { id, engine, mode, model, effort, ultracode } = conversation;
    const preferences = { [automaticModelKey(id)]: automatic ? model || "" : "" };
    if (this.canRememberPrincipalDefaults?.() !== false) {
      preferences.engine = engine;
      preferences.mode = mode;
      preferences[`engine-model-settings:${engine}`] = JSON.stringify({
        model, effort, ultracode, automatic, exact: !!model && model === this.store.preference(exactModelKey(id)),
      });
    }
    this.store.saveConversationSettings(conversation, preferences, principalSwitch);
  }
  setDelegation(value: Delegation) {
    this.delegation = value;
    this.store.setPreference("delegation", value);
    this.notify();
  }
  setAutoDelegate(value: boolean) {
    this.autoDelegate = value;
    this.store.setPreference("autoDelegate", value ? "1" : "0");
    this.notify();
  }
  setRoutingLearning(value: LearningMode) {
    if (!learningModes.includes(value)) throw new Error(t("models.routeInvalid"));
    this.routingLearning = value;
    this.store.setPreference("routingLearning", value);
    this.notify();
  }
  setAutoEscalate(value: boolean) {
    this.autoEscalate = value;
    this.store.setPreference("autoEscalate", value ? "1" : "0");
    this.notify();
  }
  setReviewDeliveries(value: boolean) {
    this.reviewDeliveries = value;
    this.store.setPreference("reviewDeliveries", value ? "1" : "0");
    this.notify();
  }
  setLimits(limits: Partial<Limits>) {
    const next = {
      maxActors: limits.maxActors ?? this.maxActors,
      maxDepth: limits.maxDepth ?? this.maxDepth,
    };
    checkLimits(next);
    Object.assign(this, next);
    const chosen = savedLimits(this.store);
    for (const key of limitKeys)
      if (limits[key] !== undefined) chosen[key] = limits[key];
    this.store.setPreference("delegation-limits", JSON.stringify(chosen));
    this.notify();
    void this.startQueuedTasks();
  }
  delegationDefault(): Delegation {
    return this.delegation !== "auto" &&
      !this.availableEngines().includes(this.delegation)
      ? "auto"
      : this.delegation;
  }
  private enabledEngines() {
    return (Object.keys(this.adapters) as EngineId[]).filter(
      (engine) => this.engineEnabled?.(engine) ?? true,
    );
  }
  availability(): Availability {
    const { availability } = this.conversation;
    return availability
      ? withSucceedingModels(this.store, availability, (engine) => this.offeredModels(engine))
      : this.workspaceAvailability();
  }
  workspaceAvailability() {
    const availability = workspaceAvailability(this.store, this.conversation.workspace.id);
    return withSucceedingModels(this.store, availability, (engine) => this.offeredModels(engine));
  }
  spaceAvailability() {
    return spaceAvailability(this.store, this.conversation.workspace.id, Object.keys(this.adapters) as EngineId[]);
  }
  setAvailability(scope: "workspace" | "session" | "space", value?: Availability) {
    const chosen = value === undefined
      ? undefined
      : withKnownModels(checkAvailability(value), (engine) => this.offeredModels(engine));
    if (scope === "space")
      saveSpaceAvailability(this.store, this.conversation.workspace.id, Object.keys(this.adapters) as EngineId[], chosen);
    else if (scope === "workspace")
      this.store.setPreference(
        availabilityKey(this.conversation.workspace.id),
        chosen ? JSON.stringify(chosen) : "",
      );
    else {
      const { availability: _, ...rest } = this.conversation;
      this.conversation = chosen ? { ...rest, availability: chosen } : rest;
      this.store.saveConversation(this.conversation);
    }
    this.notify();
    this.followPermittedSameAgentEngine();
  }
  private permittedSameAgentEngine() {
    const available = this.availableEngines();
    if (available.includes(this.conversation.engine)) return undefined;
    return sameAgentEngine(available, this.conversation.engine);
  }
  followPermittedSameAgentEngine() {
    const replacement = this.permittedSameAgentEngine();
    if (!replacement || this.main.busy || this.switching || this.main.state === "unknown") return;
    const { effort, ultracode } = this.conversation;
    void this.switch(replacement, undefined, this.requestedModel(), undefined, { effort, ultracode }, "on-send")
      .catch(() => undefined);
  }
  refusal(engine: EngineId) {
    const name = this.infrastructure.engineProfile(engine).name;
    if (!this.enabledEngines().includes(engine)) return t("plugins.notConnected", { name });
    if (!this.availableEngines().includes(engine)) return t("core.agentUnavailable", { name });
  }
  availableEngines() {
    return permittedEngines(this.store, this.conversation.workspace.id, this.enabledEngines(), this.conversation.availability);
  }
  allowedModels(engine: EngineId) {
    return this.availability().models?.[engine];
  }
  refreshDelegationUsage() {
    if (
      this.autoDelegate &&
      this.delegationDefault() === "auto" &&
      this.maxActors > 1 &&
      this.maxDepth > 0 &&
      this.availableEngines().length > 1 &&
      this.usageBoard.isOlderThan(delegationUsageMaxAgeMs)
    )
      void this.refreshUsage(true).catch(() => {});
  }
  routeCandidates(preferred: EngineId): RouteCandidate[] {
    this.usageBoard.rememberReportedCapacity();
    return this.availableEngines().map((engine) => {
      const allowed = this.allowedModels(engine);
      const models = this.offeredModels(engine).filter((model) => !allowed || allowed.includes(model.id));
      return {
        engine,
        models: modelProfiles(this.store, engine, models),
        capabilities: this.infrastructure.engineProfile(engine).capabilities,
        capacity: this.usageBoard.capacity.get(engine)?.bucket,
        preferred: engine === preferred,
      };
    });
  }
  familyModel(engine: EngineId, model: string) {
    const allowed = this.allowedModels(engine);
    const models = this.offeredModels(engine).filter((option) => !allowed || allowed.includes(option.id));
    if (models.some((option) => option.id === model)) return model;
    return modelProfiles(this.store, engine, models).find((profiled) => profiled.newest && modelFamily(profiled.model.id) === model.toLowerCase())?.model.id ?? model;
  }
  orchestration(mode = this.conversation.mode) {
    const accounts = readAgentAccounts(this.store);
    return orchestrationGuide(mode, {
      suggestedEditors: suggestedEditors(this.maxActors - 1, this.tasks, this.usage, this.conversation.goal),
      accountTag: engine => accounts.find(account => account.id === engine)?.tag,
      maxActors: this.maxActors,
      maxDepth: this.maxDepth,
      autoDelegate: this.autoDelegate,
      autoEscalate: this.autoEscalate,
      remoteMachines: this.machines?.list().filter(machine=>machine.enabled).slice(0,12).map(({id,health,freeSlots,directAllowed,assignment})=>({
        id,status:health?.status??"unknown",engines:health?.engines,freeSlots,directAllowed,assignment,
      })),
      preferred: this.delegationDefault(),
      outcomeSummary: () => this.outcomeSummary(),
      routeCandidates: (preferred) =>
        this.routeCandidates(preferred === "auto" ? this.main.engine : preferred),
      capacityLabel: (engine) => this.usageBoard.capacity.get(engine)?.label,
      allowedModels: (engine) => this.allowedModels(engine),
    });
  }
  private requestApproval(
    actor: Actor,
    request: Omit<Permission, "actorId">,
  ): Promise<PermissionAnswer> {
    return approvals.requestApproval(approvalsContext(this), actor, request);
  }
  async askUser(
    actorId: string,
    input: { title?: string; detail?: string; questions: Question[] },
  ) {
    const actor = this.requireActor(actorId);
    const questions = normalizeQuestions(input?.questions);
    const title =
      (typeof input.title === "string" && input.title.trim()) ||
      questions[0]!.header ||
      questions[0]!.question.slice(0, 80);
    const detail = typeof input.detail === "string" ? input.detail.trim() : "";
    if (actor === this.main) this.turnHadSignal = true;
    const answer = await this.requestApproval(actor, {
      id: randomUUID(),
      title,
      detail,
      questions,
    });
    return {
      answered: answer.allow,
      answers: answer.answers ?? {},
      ...(answer.text ? { text: answer.text } : {}),
    };
  }
  async requestSecret(actorId: string, request: { label: string; purpose?: string }) {
    const actor = this.requireActor(actorId);
    if (actor === this.main) this.turnHadSignal = true;
    const answer = await this.requestApproval(actor, {
      id: randomUUID(),
      kind: "secret",
      title: t("mcp.secretRequestTitle"),
      detail: request.purpose ?? "",
      questions: [{ question: request.label }],
    });
    if (!answer.allow) throw new Error(t("mcp.secretCancelled"));
    if (typeof answer.secret !== "string" || !answer.secret.trim() || /[\r\n]/.test(answer.secret))
      throw new Error(t("mcp.secretRequired"));
    return answer.secret;
  }
  sink(actor: Actor): EventSink {
    return {
      emit: (event) => this.receiveEvent(actor, event),
      ask: (request) => this.writes.pending ? this.writes.drain().then(() => this.requestApproval(actor, request)) : this.requestApproval(actor, request),
    };
  }
  answer(id: string, answer: PermissionAnswer) {
    this.decisions.get(id)?.(answer);
  }
  denyPending(actor: Actor) {
    for (const permission of [...this.permissions])
      if (permission.actorId === actor.id) this.answer(permission.id, { allow: false });
  }
  sessionInstructions(actor: Actor): { text: string; digest: string; record: boolean; } {
    return sessionOpening.sessionInstructions(this.sessionOpeningContext, actor);
  }
  rememberSessionInstructions(actor: Actor, context: sessionOpening.SessionInstructions): void {
    return sessionOpening.rememberSessionInstructions(this.sessionOpeningContext, actor, context);
  }
  open(
    actor: Actor,
    mode: Mode,
    model?: string,
    rootId = this.conversation.workspace.activeRootId,
    settings: sessionOpening.SessionSettings = actor.task
      ? { effort: actor.task.effort }
      : this.conversation,
  ): Promise<SessionOptions> {
    return sessionOpening.open(this.sessionOpeningContext, actor, mode, model, rootId, settings);
  }
  recordSession(actor: Actor, id: string, probe?: EventData["session"]["probe"]): void {
    return sessionOpening.recordSession(this.sessionOpeningContext, actor, id, probe);
  }
  context(actor: Actor, after = 0, exclude?: number, options: sessionOpening.ContextOptions = false): string {
    return sessionOpening.conversationContext(this.sessionOpeningContext, actor, after, exclude, options);
  }
  selectedModel(): ModelOption | undefined {
    const capabilities = this.main.session?.capabilities;
    const id = capabilities?.selectedModel || this.conversation.model;
    const models = capabilities ? sessionOpening.catalogueOf(capabilities) : [];
    return (
      models.find((model) => model.id === id) ||
      (!id ? models.find((model) => model.isDefault) || models[0] : undefined)
    );
  }
  offeredModels(engine: EngineId): ModelOption[] {
    const saved = this.savedCatalogues.read(engine);
    return saved.length ? saved : this.cachedModels(engine);
  }
  cachedModels(engine: EngineId): ModelOption[] {
    const principal = this.main?.engine === engine ? this.main.session?.capabilities.modelOptions : undefined;
    if (principal?.length) return principal;
    const live = [...this.actors.values()].find((actor) => actor.engine === engine && actor.session)
      ?.session?.capabilities.modelOptions;
    if (live?.length) return live;
    return this.savedCatalogues.read(engine);
  }
  modelOptions(): Promise<ModelOption[]> {
    const catalogue = () => sessionOpening.catalogueOf(this.main.session!.capabilities);
    if (this.main.session) return Promise.resolve(catalogue());
    if (this.modelRefresh) return this.modelRefresh;
    const request = (async () => {
      const actor = this.main;
      while (
        actor === this.main &&
        actor.busy &&
        !actor.session &&
        !this.closing
      )
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (this.closing) throw new Error(t("core.sessionClosing"));
      if (!this.main.session) await this.switch(this.conversation.engine);
      return catalogue();
    })().finally(() => {
      this.modelRefresh = undefined;
    });
    this.modelRefresh = request;
    return request;
  }
  async configure(settings: RunSettings & { model?: string; mode?: Mode }) {
    const mode =
      settings.mode === "code"
        ? "auto"
        : settings.mode || this.conversation.mode;
    if (!["goal", "plan", "auto", "code"].includes(mode))
      throw new Error(t("core.chooseMode"));
    if (
      settings.mode !== undefined &&
      Object.keys(settings).every((key) => key === "mode")
    ) {
      if (mode === this.conversation.mode) return;
      await this.switch(
        this.conversation.engine,
        mode,
        undefined,
        undefined,
        undefined,
        "on-send",
      );
      return;
    }
    const requestedModel = () => Object.hasOwn(settings, "model") ? settings.model : this.requestedModel();
    const requestedEffort = (model: string | undefined) => Object.hasOwn(settings, "effort")
      ? settings.effort
      : !Object.hasOwn(settings, "model") || model === this.conversation.model
        ? this.conversation.effort : undefined;
    const cached = !this.main.session && !this.main.busy && !this.modelRefresh
      ? this.cachedModels(this.main.engine)
      : [];
    const cachedModelId = requestedModel();
    const cachedModel = cachedChoice(cached, cachedModelId);
    const useCache = !!cachedModel &&
      canRunWith(cachedModel, requestedEffort(cachedModelId), settings.ultracode);
    const models = useCache ? cached : await this.modelOptions();
    const model = requestedModel();
    const selected =
      models.find((option) => option.id === model) ||
      (!model ? this.selectedModel() ?? (useCache ? cachedModel : undefined) : undefined);
    if (model && !selected)
      throw new Error(t("core.modelNotAnnounced"));
    const allowed = this.allowedModels(this.conversation.engine);
    if (model && allowed && model !== this.conversation.model && !allowed.includes(model))
      throw new Error(t("core.modelUnavailable", { model, models: allowed.join(", ") }));
    const effort = requestedEffort(model);
    if (effort && !selected?.efforts.includes(effort))
      throw new Error(t("core.effortUnsupported"));
    let ultracode = settings.ultracode ?? this.conversation.ultracode ?? false;
    if (ultracode && !supportsUltracode(selected)) {
      if (settings.ultracode === true)
        throw new Error(t("core.ultracodeUnavailable"));
      ultracode = false;
    }
    const { engine, model: previousModel, workspace } = this.conversation;
    const choice = Object.hasOwn(settings, "model")
      ? { exactModel: this.olderChoice(engine, model) }
      : { succeeds: model && model !== previousModel ? previousModel : undefined };
    await this.switch(engine, mode, model, workspace.activeRootId, {
      effort,
      ultracode,
      ...choice,
      validateCatalogue: useCache
        ? catalogueValidator(model, effort, ultracode)
        : undefined,
    });
  }
  refreshUsage(quiet = false): Promise<AgentUsage[]> {
    return this.usageBoard.refresh(quiet);
  }
  goalStatus(): GoalState | undefined {
    return goalTurns.goalStatus(this.goalTurnsContext);
  }
  updateGoalSteps(
    actorId: string,
    steps: Array<{ id?: string; title: string; status: GoalStepStatus; note?: string }>,
  ): GoalState {
    return goalTurns.updateGoalSteps(this.goalTurnsContext, actorId, steps);
  }
  verifyAndCompleteGoal(actorId: string, evidence: string, remote?: GoalState["checks"]) {
    return goalTurns.verifyAndCompleteGoal(this.goalTurnsContext, actorId, evidence, remote);
  }
  updateGoal(
    actorId: string,
    status: "complete" | "blocked",
    evidence: string,
  ): GoalState {
    return goalTurns.updateGoal(this.goalTurnsContext, actorId, status, evidence);
  }
  pauseGoal(): Promise<void> {
    return goalTurns.pauseGoal(this.goalTurnsContext);
  }
  removeGoal(): Promise<void> {
    return goalTurns.removeGoal(this.goalTurnsContext);
  }
  clearGoalForNew(): Promise<void> {
    return goalTurns.clearGoalForNew(this.goalTurnsContext);
  }
  proposePlanExit(
    actorId: string,
    input: {
      summary: string;
      recommendedMode: "auto" | "goal";
      goalObjective?: string;
      steps?: Array<{ id?: string; title: string; status?: GoalStepStatus; note?: string }>;
    },
  ): PlanProposal {
    return goalTurns.proposePlanExit(this.goalTurnsContext, actorId, input);
  }
  applyPlanDecision(decision: {
    proposalId: string;
    mode: "auto" | "goal" | "stay";
    objective?: string;
    execute?: boolean;
  }): Promise<void> {
    return goalTurns.applyPlanDecision(this.goalTurnsContext, decision);
  }
  resumeGoal(): Promise<void> {
    return goalTurns.resumeGoal(this.goalTurnsContext);
  }
  removeQueuedMessage(id: string): QueuedMessage | undefined {
    return goalTurns.removeQueuedMessage(this.goalTurnsContext, id);
  }
  submitMessage(
    text: string,
    editable?: Pick<QueuedMessage, "draft" | "attachments" | "questionId">,
  ): Promise<boolean> {
    return goalTurns.submitMessage(this.goalTurnsContext, text, editable);
  }
  steer(text: string): Promise<boolean> {
    return goalTurns.steer(this.goalTurnsContext, text);
  }
  sendNow(id: string): Promise<void> {
    return goalTurns.sendNow(this.goalTurnsContext, id);
  }
  resumeQueue(): Promise<void> {
    return goalTurns.resumeQueue(this.goalTurnsContext);
  }
  send(text: string, nativeCommand = false, questionId?: string, displayedMessageId?: number): Promise<boolean> {
    return goalTurns.send(this.goalTurnsContext, text, { isNativeCommand: nativeCommand, questionId, displayedMessageId });
  }
  private readonly principalSwitchingContext = principalSwitchingContext(this, {
    createMainActor: (engine, generation) => this.newMain(engine, generation),
    readRememberedSettings: (engine) => this.remembered(engine),
    listEnabledEngines: () => this.enabledEngines(),
  });
  stopMain(options?: { keepTasks?: boolean }): Promise<void> {
    return principalSwitching.stopMain(this.principalSwitchingContext, options);
  }
  closePrincipalSession(actor: Actor): Promise<void> {
    return principalSwitching.closePrincipalSession(this.principalSwitchingContext, actor);
  }
  switch(
    engine: EngineId,
    mode: Mode | undefined = undefined,
    model?: string,
    rootId?: string,
    settings?: sessionOpening.SessionSettings,
    connection?: "eager" | "on-send",
  ): Promise<void> {
    return principalSwitching.switchPrincipal(this.principalSwitchingContext, {
      engine, mode, model, rootId, settings, connection,
    });
  }
  requireActor(actorId: string): Actor {
    return delegation.requireActor(this.delegationContext, actorId);
  }
  spawn(
    actorId: string,
    input: DelegationRequest,
    extra: delegation.TaskDelivery = {},
  ): Promise<Task> {
    return delegation.spawn(this.delegationContext, actorId, input, extra);
  }
  startQueuedTasks(): Promise<void> {
    return delegation.startQueuedTasks(this.delegationContext);
  }
  latestReview(reviewTarget: string, rootId?: string): Task {
    return delegation.latestReview(this.delegationContext, reviewTarget, rootId);
  }
  requestReview(target: { taskId: string } | { rootId: string }): Promise<Task> {
    return delegation.requestReview(this.delegationContext, target);
  }
  reviewsStarting = new Set<string>();
  decideReviewFinding(reviewId: string, findingId: string, action: "fix" | "invalidate"): Promise<void> {
    return delegation.decideReviewFinding(this.delegationContext, reviewId, findingId, action);
  }
  callOf(task: Task): string | undefined {
    return delegation.callOf(this.delegationContext, task);
  }
  interruptTask(id: string): Promise<void> {
    return delegation.interruptTask(this.delegationContext, id);
  }
  manages(actorId: string, taskId: string): boolean {
    return delegation.manages(this.delegationContext, actorId, taskId);
  }
  waitTask(actorId: string, id: string, timeoutMs = 10000): Promise<Task> {
    return delegation.waitTask(this.delegationContext, actorId, id, timeoutMs);
  }
  message(actorId: string, targetId: string, text: string, origin: "agent" | "user" = "agent"): { queued: boolean; } {
    return delegation.message(this.delegationContext, actorId, targetId, text, origin);
  }
  engineName(engine: EngineId): string {
    return this.infrastructure.engineProfile(engine).name;
  }
  lastRow(): number {
    return voiceHandoffs.lastRow(this.voiceHandoffsContext);
  }
  said(actor: Actor, after: number): string[] {
    return voiceHandoffs.assistantReplies(this.voiceHandoffsContext, actor, after);
  }
  handoff(
    id: string,
    state: string,
    start?: Pick<ToolStep, "title" | "target">,
  ): boolean {
    return voiceHandoffs.handoff(this.voiceHandoffsContext, id, state, start);
  }
  tellCall(text: string): void {
    return voiceHandoffs.tellCall(this.voiceHandoffsContext, text);
  }
  settleAsk(id: string, state: string, outcome = "", who = "The main session"): void {
    return voiceHandoffs.settleAsk(this.voiceHandoffsContext, id, state, outcome, who);
  }
  askPrincipal(actorId: string, message: string): { state: string; note: string; } {
    return voiceHandoffs.askPrincipal(this.voiceHandoffsContext, actorId, message);
  }
  askDelegate(actorId: string, message: string): { state: string; note: string; } {
    return voiceHandoffs.askDelegate(this.voiceHandoffsContext, actorId, message);
  }
  openCall(
    agent: { engine: EngineId; model?: string; effort?: string },
    sideQuestion = false,
    target?: string,
  ): Promise<Actor> {
    return voiceHandoffs.openCall(this.voiceHandoffsContext, agent, sideQuestion, target);
  }
  callPending(): boolean {
    return voiceHandoffs.callPending(this.voiceHandoffsContext);
  }
  requestCallEnd(actorId: string) {
    return voiceHandoffs.requestCallEnd(this.voiceHandoffsContext, actorId);
  }
  callTurn(heard: string) {
    return voiceHandoffs.callTurn(this.voiceHandoffsContext, heard);
  }
  interruptCall(): Promise<void> {
    return voiceHandoffs.interruptCall(this.voiceHandoffsContext);
  }
  closeCall(): Promise<void> {
    return voiceHandoffs.closeCall(this.voiceHandoffsContext);
  }
  recordDictation(data: Omit<EventData["dictation"], "version">): void {
    return voiceHandoffs.recordDictation(this.voiceHandoffsContext, data);
  }
  review(actorId: string, taskId: string): ReturnType<typeof workspaceIntegration.review> {
    return workspaceIntegration.review(this.workspaceIntegrationContext, actorId, taskId);
  }
  apply(actorId: string, taskId: string, revision: string): Promise<ChangeSet> {
    return workspaceIntegration.apply(this.workspaceIntegrationContext, actorId, taskId, revision);
  }
  compare(
    choices: readonly BestOfNChoice[],
    prompt: string,
    group = randomUUID(),
  ): Promise<{ group: string; tasks: Task[]; }> {
    return workspaceIntegration.compare(this.workspaceIntegrationContext, choices, prompt, group);
  }
  choose(taskId: string): Promise<ChangeSet> {
    return workspaceIntegration.choose(this.workspaceIntegrationContext, taskId);
  }
  listCheckpoints(rootId = this.conversation.workspace.activeRootId): Promise<Checkpoint[]> {
    return workspaceIntegration.listCheckpoints(this.workspaceIntegrationContext, rootId);
  }
  reviewCheckpoint(repository: string, ref: string) {
    return this.changes.reviewCheckpoint(repository, this.conversation.id, ref);
  }
  restoreCheckpoint(
    ref: string,
    rootId = this.conversation.workspace.activeRootId,
  ): Promise<CheckpointRestore> {
    return workspaceIntegration.restoreCheckpoint(this.workspaceIntegrationContext, ref, rootId);
  }
  invalidateMcpSession(name: string) {
    if (!this.main.session) return;
    this.main.pendingMcpChanges ??= new Set();
    this.main.pendingMcpChanges.add(name);
  }
  async importMcp(path: string) {
    const previous = this.mcpSources;
    const sources = [...new Set([...previous, path])];
    await this.infrastructure.sessionReaders.loadMcpSources(
      sources,
      this.conversation.workspace,
      activeRoot(this.conversation.workspace).path,
    );
    this.mcpSources = sources;
    try {
      await this.switch(this.conversation.engine);
      this.store.setPreference(
        `conversation-mcp-sources:${this.conversation.id}`,
        JSON.stringify(sources),
      );
    } catch (error) {
      this.mcpSources = previous;
      throw error;
    }
  }
  reconcile(): Promise<string | undefined> {
    return workspaceIntegration.reconcile(this.workspaceIntegrationContext);
  }
  acknowledgeReconciliation(): Promise<void> {
    return workspaceIntegration.acknowledgeReconciliation(this.workspaceIntegrationContext);
  }
  async shutdown() {
    if (this.closing) return;
    this.closing = true;
    this.integrationCancellation.abort();
    this.disposeExecution?.();
    await this.closeCall();
    if (this.conversation.goal) {
      this.conversation.goal = pausedGoal(this.conversation.goal);
      this.store.saveConversation(this.conversation);
    }
    for (const permission of [...this.permissions]) this.answer(permission.id, { allow: false });
    await Promise.allSettled(
      [...this.actors.values()].map((actor) =>
        withTimeout(
          (async () => {
            if (actor.busy && actor.session)
              await actor.session.interrupt().catch(() => {});
            await actor.session?.close();
            await actor.busy;
          })(),
          Coordinator.shutdownActorMs,
        ).finally(() => {
          this.endToolActivities(actor);
          this.endNativeAgents(actor, true);
        }),
      ),
    );
    while (this.switching) await new Promise((resolve) => setTimeout(resolve, 50));
    await Promise.allSettled(this.applying);
    await this.flush();
    for (const task of this.tasks.filter(
      (task) =>
        !settledStates.includes(task.state) &&
        !(task.awaitingAuthentication && !task.dispatched),
    )) {
      task.state = "unknown";
      this.saveTask(task);
    }
    this.store.release(this.conversation.id);
    this.store.close();
  }
  actor(id: string) {
    return this.requireActor(id);
  }
  private readonly goalTurnsContext = goalTurnsContext(this);
  private readonly delegationContext = delegationContext(this);
  private readonly voiceHandoffsContext = voiceHandoffsContext(this);
  private readonly workspaceIntegrationContext = workspaceIntegrationContext(this);
  private readonly actorEventsContext = actorEventsContext(this);
  private readonly sessionOpeningContext = sessionOpeningContext(this);
}
