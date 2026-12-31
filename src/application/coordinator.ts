import type { ProjectPanel } from "../ports/project-panel";
import type { Autopilot } from "../ports/autopilot";
import type { ComputerControl } from "../ports/computer-control";
import type { TaskBrowsers } from "../ports/live-browser";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { t } from "../i18n/core";
import { modelProfiles } from "./model-profiles";
import { selectRoute, type RouteCandidate } from "../domain/models/select";
import {
  learningModes,
  type LearningMode,
} from "../domain/models/types";
import type { DelegationRequest } from "./delegation-routing";
import type { Actor } from "./actor";
import { AgentUsageBoard } from "./agent-usage-board";
import * as approvals from "./approvals";
import { workspaceAvailability, permittedEngines, spaceAvailability } from "./availability";
import {
  actorEventsContext,
  type CoordinatorSetup,
  approvalsContext,
  delegationContext,
  goalTurnsContext,
  principalSwitchingContext,
  sessionOpeningContext,
  voiceHandoffsContext,
  workspaceIntegrationContext,
} from "./coordinator-contexts";
import { checkLimits, initialLimit, limitKeys, savedLimits, type Limits } from "./limits";
import type { EditorAccess } from "../ports/editor-access";
import type { MachineInventory } from "../ports/machine-inventory";
import { readOnlyTurn } from "./read-only-turn";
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
import * as goalTurns from "./goal-turns";
import { modelsKey } from "./models";
import { withSucceedingModels } from "./model-succession";
import { OrderedWrites } from "./ordered-writes";
import type { CoordinatorStore, PrincipalSwitchRecord } from "../ports/persistence";
import * as principalSwitching from "./principal-switching";
import * as sessionOpening from "./session-opening";
import { TaskList } from "./task-list";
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
  type AccountEngineId,
} from "../domain/types";
import * as voiceHandoffs from "./voice-handoffs";
import { activeRoot } from "../domain/workspace";
import * as workspaceIntegration from "./workspace-integration";
import { setAvailability, followPermittedSameAgentEngine, type AvailabilityScope } from "./availability-changes";
import { claimSavedConversation, leaveRemovedAccount, loadPreferences, newConversation, restoreConversation } from "./conversation-startup";
import { shutdown } from "./coordinator-shutdown";
import { completeLogin, dismissLogin, requestLogin } from "./login-requests";
import { cachedModels, familyModel, modelOptions, olderChoice, rememberSettings, rememberedSettings, requestedModel, selectedModel, succeedingPrincipalModel } from "./model-selection";
import { describeOrchestration, refreshDelegationUsage } from "./orchestration-options";
import { configure } from "./run-configuration";
import { askUser, requestSecret } from "./user-requests";
type PrincipalSwitchOptions = Omit<principalSwitching.SwitchRequest, "engine">;

export type { Actor } from "./actor";
export const principalTranscriptRowLimit = 400;
const readOnlyTurnTimeoutMs = 3 * 60_000;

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
  readonly usageBoard: AgentUsageBoard;
  get usageReports() { return this.usageBoard.reports; }
  set usageReports(reports: AgentUsage[]) { this.usageBoard.reports = reports; }
  get usageLoading() { return this.usageBoard.loading; }
  modelRefresh?: Promise<ModelOption[]>;
  readonly savedCatalogues = new SavedCatalogues((engine) => this.store.preference(modelsKey(engine)));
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
  computerControl?: ComputerControl;
  autopilot?: Autopilot;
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
    readonly infrastructure: CoordinatorSetup,
  ) {
    super();
    const { changes, resumeId, maxActors, maxDepth, initialConversation } = infrastructure;
    this.changes = changes;
    this.usageBoard = new AgentUsageBoard(adapters, {
      principal: () => this.main,
      workspacePath: () => activeRoot(this.conversation.workspace).path,
      notify: () => this.notify(),
    });
    const chosenLimits = savedLimits(store);
    this.maxActors = initialLimit("maxActors", { requested: maxActors, saved: chosenLimits, environmentVariable: "CODEBUN_MAX_AGENTS", fallback: 4 });
    this.maxDepth = initialLimit("maxDepth", { requested: maxDepth, saved: chosenLimits, environmentVariable: "CODEBUN_MAX_DEPTH", fallback: 2 });
    loadPreferences(this);
    this.conversation = resumeId
      ? claimSavedConversation(this, resumeId, workspace)
      : newConversation(this, workspace, initialConversation);
    if (!resumeId) store.claim(this.conversation.id);
    try {
      restoreConversation(this, this.delegationContext);
    } catch (error) {
      store.release(this.conversation.id);
      throw error;
    }
  }
  leaveRemovedAccount(account: AccountEngineId) {
    return leaveRemovedAccount(this, account);
  }
  requestLogin(engine: EngineId, connection?: LoginConnection) {
    requestLogin(this, engine, connection);
  }
  dismissLogin(engine: EngineId) {
    dismissLogin(this, engine);
  }
  completeLogin(engine: EngineId): Promise<LoginConnection | undefined> {
    return completeLogin(this, engine);
  }
  newMain(engine: EngineId, generation: number): Actor {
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
  ) {
    this.store.addMessage(
      this.conversation.id,
      actor.id,
      { role, content: text, engine, sender: role === "assistant" ? this.identity(actor) : undefined },
    );
    this.notify();
  }
  logAuthored(actor: Actor, text: string, sender: NonNullable<Message["sender"]>) {
    this.store.addMessage(this.conversation.id, actor.id, { role: "assistant", content: text, engine: sender.engine, sender });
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
  requestedModel() {
    return requestedModel(this);
  }
  succeedingModel(): string | undefined {
    return succeedingPrincipalModel(this);
  }
  olderChoice(engine: EngineId, model: string | undefined) {
    return olderChoice(this, engine, model);
  }
  remember(automatic: boolean, conversation = this.conversation, principalSwitch?: PrincipalSwitchRecord) {
    rememberSettings(this, { automatic, conversation, principalSwitch });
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
  enabledEngines() {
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
  setAvailability(scope: AvailabilityScope, value?: Availability) {
    setAvailability(this, scope, value);
  }
  followPermittedSameAgentEngine() {
    followPermittedSameAgentEngine(this);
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
    refreshDelegationUsage(this);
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
    return familyModel(this, engine, model);
  }
  orchestration(mode = this.conversation.mode) {
    return describeOrchestration(this, mode, () => this.outcomeSummary());
  }
  private requestApproval(
    actor: Actor,
    request: Omit<Permission, "actorId">,
  ): Promise<PermissionAnswer> {
    return approvals.requestApproval(approvalsContext(this), actor, request);
  }
  askUser(
    actorId: string,
    input: { title?: string; detail?: string; questions: Question[] },
  ) {
    return askUser(this, actorId, input);
  }
  requestSecret(actorId: string, request: { label: string; purpose?: string }) {
    return requestSecret(this, actorId, request);
  }
  requestPermission(actorId: string, request: Omit<Permission, "actorId">): Promise<PermissionAnswer> {
    const actor = this.requireActor(actorId);
    if (actor === this.main) this.turnHadSignal = true;
    return this.requestApproval(actor, request);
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
    target: sessionOpening.SessionTarget = {},
  ): Promise<SessionOptions> {
    return sessionOpening.open(this.sessionOpeningContext, actor, mode, target);
  }
  recordSession(actor: Actor, id: string, probe?: EventData["session"]["probe"]): void {
    return sessionOpening.recordSession(this.sessionOpeningContext, actor, id, probe);
  }
  context(actor: Actor, after = 0, exclude?: number, options: sessionOpening.ContextOptions = false): string {
    return sessionOpening.conversationContext(this.sessionOpeningContext, actor, { after, exclude, options });
  }
  selectedModel(): ModelOption | undefined {
    return selectedModel(this);
  }
  offeredModels(engine: EngineId): ModelOption[] {
    const saved = this.savedCatalogues.read(engine);
    return saved.length ? saved : this.cachedModels(engine);
  }
  cachedModels(engine: EngineId): ModelOption[] {
    return cachedModels(this, engine);
  }
  modelOptions(): Promise<ModelOption[]> {
    return modelOptions(this);
  }
  configure(settings: RunSettings & { model?: string; mode?: Mode }) {
    return configure(this, settings);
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
    readRememberedSettings: (engine) => rememberedSettings(this, engine),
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
    options: PrincipalSwitchOptions = {},
  ): Promise<void> {
    return principalSwitching.switchPrincipal(this.principalSwitchingContext, { ...options, engine });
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
    return delegation.message(this.delegationContext, { from: actorId, to: targetId, text, origin });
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
    return voiceHandoffs.settleAsk(this.voiceHandoffsContext, { id, state, outcome, respondent: who });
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
  shutdown() {
    return shutdown(this, Coordinator.shutdownActorMs);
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
