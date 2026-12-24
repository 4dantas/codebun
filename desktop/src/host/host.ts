import { recordPerformance } from "../../../src/application/performance";
import { watchInstallations } from "./execution/installations";
import { terminalScope } from "./sessions/machine-workspace";
import { MACHINE_WORKSPACE_SOURCE } from "../../../src/domain/workspace-scope";
import { resolve } from "node:path";
import { CatalogueRefresh } from "../../../src/application/models";
import type { ModelOption } from "../../../src/domain/types";
import {
  errorMessage,
  providerEngine,
  type EngineId,
  type QueuedMessage,
} from "../../../src/domain/types";
import { systemLocale, isLocale, type Locale } from "../../../src/i18n";
import { t, variants } from "../../../src/i18n/core";
import type { ControlServer } from "../../../src/adapters/mcp/control";
import type { AgentConnections } from "../../../src/application/agent-connections";
import type { RtkStatus } from "../../../src/domain/rtk";
import type { LocalCoordinator as Coordinator } from "../../../src/composition/local-coordinator";
import {
  isProcessAlive,
  sessionsRevisionNow,
} from "../../../src/adapters/storage/store";
import { type Modal } from "../../../src/presentation/commands/commands";
import { trashEntry } from "../../../src/adapters/workspace/files";
import { repositoryOf } from "../../../src/adapters/workspace/load";
import {
  type BackgroundInput,
  type BackgroundResult,
} from "../features/api/host";
import { bindWhiteboardService, hostFeatures } from "../features/registry.host";
import { FeatureServices } from "../features/kernel/services";
import type {
  CommandInput,
  Commands,
  SessionSummary,
  SessionsDelta,
  Snapshot,
  SnapshotDelta,
  TranscriptDelta,
} from "../contracts/protocol";
import type { RemoteRequest } from "../contracts/remote";
import { type ThemeSnapshot } from "../contracts/themes";
import { Btw } from "./sessions/btw";
import { runReportingErrors } from "./composition/run-reporting-errors";
import { Containers } from "./workspace/containers";
import * as focusNotifications from "./windows/focus-notifications";
import { hostCommands, requireEngine } from "./commands/host-commands";
import { returnDraftTo } from "./commands/returned-draft";
import { AgentLogin } from "./services/agent-login";
import { HostContextState } from "./composition/host-context-state";
import {
  createCommandsContext,
  createFocusNotificationsContext,
  createHostWindowContext,
  createRemoteDispatchContext,
  createSessionProjectionContext,
  createSessionSupervisionContext,
  type HostContextPorts,
} from "./composition/host-contexts";
import { spacesKey } from "./sessions/project-spaces";
import { notificationsKey, workspaceKey, type HostOptions } from "./ports/host-ports";
import * as hostWindow from "./windows/host-window";
import { dropTasksLeftovers, memoryTimer } from "./services/memory";
import { RemoteConnection } from "./services/remote";
import * as remoteDispatch from "./commands/remote-dispatch";
import * as sessionProjection from "./sessions/session-projection";
import * as sessionSupervision from "./sessions/session-supervision";
import { close } from "./composition/session-lifecycle";
import { SessionFactories } from "./composition/session-factories";
import { swap, WorkspaceOpenError } from "./sessions/session-swap";
import { buildSessionSnapshot } from "./sessions/session-snapshot";
import { themeSnapshot } from "./sessions/theme-snapshot";
import type { Parked } from "./sessions/session-activity";
import { observeSessions } from "./sessions/session-ownership";
import { readMetricsInWorker } from "./storage-client";
import { createTerminals } from "./workspace/terminals";
import { Voice } from "./voice/voice";
import { WorkspaceFiles } from "./workspace/workspace-files";
import { HostPressureMonitor } from "./services/host-pressure-monitor";
import { createHostPressurePorts } from "./services/host-pressure-ports";
export { isExternalUrl } from "./commands/host-commands";
export type { HostOptions } from "./ports/host-ports";

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export class Host {
  private readonly contextState = new HostContextState();
  private stopObservingSessions?: () => Promise<void>;
  core!: Coordinator;
  plugins!: AgentConnections;
  private isWelcomeScreen = false;
  private readonly sessionFactories: SessionFactories;
  private pushTimer?: ReturnType<typeof setTimeout>;
  private updateCheckTimer?: ReturnType<typeof setInterval>;
  private readonly hostPressure = new HostPressureMonitor(
    createHostPressurePorts({
      coordinators: () => [
        ...(this.core ? [this.core] : []),
        ...[...this.parked.values()].map((parked) => parked.core),
      ],
      emit: (pressure) => this.options.emit("hostPressure", pressure),
    }),
  );
  private rtk?: RtkStatus;
  private readonly agentLogin: AgentLogin;
  private readonly features: FeatureServices;
  private readonly whiteboard: ReturnType<typeof bindWhiteboardService>;
  private readonly parked = new Map<string, Parked<Coordinator>>();
  private isApplyingPendingSettings = false;

  constructor(private options: HostOptions) {
    this.sessionFactories = new SessionFactories(
      options,
      () => this.core.store,
      this.guarded,
      (enabled) => {
        if (this.rtk) this.rtk = { ...this.rtk, enabled };
        this.schedule();
      },
    );
    this.contextState.containers = new Containers(
      undefined,
      undefined,
      () => this.contextState.locale,
    );
    this.contextState.workspaceFiles = this.createWorkspaceFiles();
    this.stopWatchingInstallations = watchInstallations(this.schedule);

    const whiteboard = this.createWhiteboardService();
    this.whiteboard = whiteboard;
    this.handlers = hostCommands(
      createCommandsContext(this.contextState, this.contextPorts, () =>
        this.memory.wake(),
      ),
      whiteboard.commands,
    );
    this.contextState.remote = new RemoteConnection({
      assets: options.remoteAssets ?? resolve(import.meta.dir, "../../dist"),
      call: (request) => this.remoteCall(request),
      locale: () => this.contextState.locale,
    });
    this.contextState.terminals = this.createTerminalPort();
    this.contextState.voice = this.createVoice(whiteboard);
    this.features = this.createFeatureServices();
    this.contextState.btw = this.createBtw();
    this.agentLogin = this.createAgentLogin();
    this.hostPressure.start();
  }

  private createWorkspaceFiles() {
    return new WorkspaceFiles({
      core: () => this.core,
      root: () => this.activeRootPath(),
      project: (id) => this.project(id),
      locale: () => this.contextState.locale,
      toast: (kind, text) => this.toast(kind, text),
      pickFolder: () => this.options.pickFolder(),
      pickFiles: () => this.options.pickFiles(),
      openWorkspace: (path) => this.openWorkspace(path, "last"),
      trash: (path) => (this.options.trash ?? trashEntry)(path),
      terminals: () => this.contextState.terminals,
    });
  }

  private createTerminalPort() {
    return (this.options.terminals ?? createTerminals)(
      (terminalId, terminalOutput, workspaceId) => {
        if (
          !this.contextState.isStopping &&
          (!workspaceId || (this.core && workspaceId === terminalScope(this.core.conversation.workspace)))
        )
          this.guarded("terminal output", () =>
            this.options.emit("terminalData", {
              id: terminalId,
              outputText: terminalOutput,
            }),
          );
      },
      () => this.schedule(),
    );
  }

  private createAgentLogin() {
    const host = this;
    return new AgentLogin({
      get core() {
        return host.core;
      },
      get plugins() {
        return host.plugins;
      },
      options: this.options,
      terminals: this.contextState.terminals,
      activeRootPath: this.contextPorts.activeRootPath,
      guarded: this.guarded,
      toast: this.contextPorts.toast,
      clearProbe: (engine) => this.clearInstallationProbe(engine),
      refreshAgentConnections: this.contextPorts.refreshAgentConnections,
    });
  }

  private clearInstallationProbe(engine: EngineId) {
    this.contextState.probeRun++;
    this.contextState.probes = this.contextState.probes.filter(
      (plugin) => plugin.id !== engine,
    );
    this.schedule();
  }

  private createWhiteboardService() {
    return bindWhiteboardService({
      isFeatureDisabled: (id) => this.features.map()[id] === false,
      session: () => this.core,
      sessionContext: () =>
        this.core.context(this.core.main, 0, undefined, true),
      emitRequest: (payload) =>
        this.options.emit("whiteboardRequest", payload),
    });
  }

  private createVoice(whiteboard: ReturnType<typeof bindWhiteboardService>) {
    return new Voice({
      engine: this.options.voice,
      changed: () => this.schedule(),
      level: (microphoneLevel) =>
        this.guarded("voice level", () =>
          this.options.emit("microphoneLevel", microphoneLevel),
        ),
      speech: (caption) =>
        this.guarded("call speech", () =>
          this.options.emit("callSpeech", caption),
        ),
      interceptCallSpeech: whiteboard.interceptDrawingCommand,
      hearing: (text) =>
        this.guarded("call hearing", () =>
          this.options.emit("callHearing", text),
        ),
      dictationPreview: (text) =>
        this.guarded("dictation preview", () =>
          this.options.emit("dictationPreview", text),
        ),
      piece: (text) =>
        this.guarded("dictation piece", () =>
          this.options.emit("dictationTextChunk", text),
        ),
      report: (operation, error) => this.report(operation, error),
      locale: () => this.contextState.locale,
      toast: (kind, text) => this.toast(kind, text),
      core: () => this.core,
      welcome: () => this.isWelcomeScreen,
    });
  }

  private createFeatureServices() {
    return new FeatureServices(this.options.plugins ?? hostFeatures, {
      report: (operation, error) => this.report(operation, error),
      session: () => this.createFeatureSessionPort(),
      preferences: () => this.core.store,
      recordGitRefresh: (sample) => recordPerformance(this.core, sample),
      metrics: (filter) => readMetricsInWorker(this.core.store.path, filter),
      rtkSavings: (path) => this.sessionFactories.managedTools.rtk.getTool().readSavings(path),
      readOnlyTurn: (prompt, instructions) =>
        this.core.readOnlyTurn(prompt, instructions),
      worktreeTasks: (path) => this.core.store.tasksInWorktree(path),
      inside: (path) => this.contextState.workspaceFiles.inside(path),
      emit: (name, payload) => this.options.emit(name, payload),
      toast: (kind, text) => this.toast(kind, text),
      locale: () => this.contextState.locale,
      work: {
        background: (input) => this.startBackground(input),
      },
    });
  }

  private createFeatureSessionPort() {
    const core = this.core;
    return {
      current: () => core.conversation,
      messages: (limit?: number) =>
        core.store.transcript(core.conversation.id, limit),
      tasks: () => core.tasks,
      onChange: (listener: () => void) => {
        core.on("change", listener);
        return () => {
          core.off("change", listener);
        };
      },
    };
  }

  private createBtw() {
    return new Btw({
      core: () => this.core,
      calling: () => !!this.contextState.voice.state().call,
      changed: () => this.schedule(),
      error: (text) => this.toast("error", text),
    });
  }

  async start() {
    const lastWorkspace = this.loadPreferencesAndObserveSessions();
    await this.restoreWorkspace(lastWorkspace);
  }

  private loadPreferencesAndObserveSessions() {
    const store = this.sessionFactories.openStore();
    try {
      const savedLocale = store.preference("locale");
      const locale = isLocale(savedLocale)
        ? savedLocale
        : systemLocale(Bun.env);
      const lastWorkspace = store.preference(workspaceKey);
      if (!this.options.resume) this.contextState.spaces.restoreSelection(store);
      const subscription = observeSessions(store.path, {
        ownershipChanged: () =>
          this.guarded("session ownership", () => {
            this.contextState.sentSessionsFingerprint = "";
            this.schedule();
          }),
        busy: () =>
          this.contextState.isStopping ||
          this.contextState.swapsInProgress > 0 ||
          !!this.contextState.voice.state().call,
        localeChanged: (locale) =>
          this.guarded("locale change", () => this.applyLocale(locale)),
        poll: () => this.guarded("session polling", () => this.pollSessions()),
      });
      this.contextState.ownership = subscription.ownership;
      this.stopObservingSessions = subscription.stop;
      this.contextState.ownership.setLocale(locale);
      return lastWorkspace ?? undefined;
    } finally {
      store.close();
    }
  }

  private async restoreWorkspace(lastWorkspace: string | undefined) {
    const { workspace, launchDirectory, welcome } = this.options;
    const launchedPath = welcome ? undefined : workspace || launchDirectory;
    let workspaceToReopen = welcome ? undefined : lastWorkspace;
    if (launchedPath) {
      workspaceToReopen =
        workspace ??
        (await repositoryOf(launchedPath).catch(() => undefined)) ??
        lastWorkspace;
    }
    this.isWelcomeScreen = false;
    try {
      if (workspaceToReopen)
        await this.openWorkspace(workspaceToReopen, this.options.resume ?? "last", { focus: launchedPath });
      else await this.open(MACHINE_WORKSPACE_SOURCE, welcome ? "new" : "last");
    } catch (error) {
      if (
        !workspaceToReopen ||
        this.contextState.isStopping ||
        ((workspaceToReopen !== lastWorkspace || workspace) &&
          !(error instanceof WorkspaceOpenError))
      )
        throw error;
      this.report("open remembered workspace", error);
      await this.open(MACHINE_WORKSPACE_SOURCE, "new");
    }
    this.guarded("drop tasks leftovers", () =>
      dropTasksLeftovers(this.core.store),
    );
    this.memory.wake();
    this.contextState.maintenance =
      this.contextState.ownership.storageMaintenance(this.core.store.path);
    this.guarded("session maintenance", () =>
      this.contextState.ownership.sweepSessions(this.core.store),
    );
  }

  private polledSpaces?: string;

  private pollSessions() {
    const core = this.core;
    if (this.contextState.isStopping || !core || core.closing) return;
    this.contextState.ownership.sweepSessions(core.store);
    const spaces = core.store.preference(spacesKey);
    if (this.polledSpaces !== spaces) {
      this.polledSpaces = spaces;
      this.schedule();
    }
    if (this.contextState.sentKeys.get("notificationsEnabled") !== this.notifications)
      this.schedule();
    const revision = core.store.sessionsVersion(core.conversation.workspace.id);
    if (revision === this.contextState.polledForeignRevision) {
      if (
        !sessionProjection.hasExpiredSnoozes(this.contextState.storedSessions?.rows) &&
        !this.contextState.storedSessions?.holders.some(
          (pid) => !isProcessAlive(pid),
        )
      )
        return;
      this.contextState.storedSessions = undefined;
      this.contextState.sentSessionsFingerprint = "";
    }
    this.contextState.polledForeignRevision = revision;
    this.schedule();
  }

  private memory = memoryTimer(() =>
    this.contextState.isStopping ||
    !this.core ||
    this.contextState.closingCores.has(this.core)
      ? undefined
      : this.core,
  );

  private shutdownTask?: Promise<void>;
  private stopWatchingInstallations: () => void;

  shutdown() {
    this.contextState.isStopping = true;
    return (this.shutdownTask ??= this.dispose());
  }

  private async dispose() {
    this.contextState.isPageListening = false;
    this.stopWatchingInstallations();
    this.contextState.unsavedFileCount = 0;
    clearTimeout(this.pushTimer);
    clearInterval(this.updateCheckTimer);
    this.hostPressure.stop();
    this.guarded("stop remote connection", () =>
      this.contextState.remote.stop(),
    );
    this.guarded("stop voice", () => this.contextState.voice.shutdown());
    this.guarded("close terminals", () =>
      this.contextState.terminals.closeAll(),
    );

    const featuresStopped = this.features
      .reset()
      .catch((error) => this.report("stop plugins", error));
    const memoryStopped = this.memory
      .stop()
      .catch((error) => this.report("stop daily memory", error));
    const auxiliaryStopped = this.sessionFactories.shutdownServices();
    await this.contextState.swapQueue;
    await featuresStopped;
    await memoryStopped;
    const serviceShutdowns = await auxiliaryStopped;
    const closedSessions = await this.closeAllSessions();
    for (const shutdownResult of [...closedSessions, ...serviceShutdowns])
      if (shutdownResult.status === "rejected")
        this.report("shutdown", shutdownResult.reason);
    await this.stopObservingSessions?.();
    this.stopObservingSessions = undefined;
  }

  private closeAllSessions() {
    this.core?.off("change", this.onSessionChange);
    const parkedSessions = [...this.parked.values()];
    this.parked.clear();
    return Promise.allSettled([
      ...this.contextState.shutdowns.values(),
      ...(this.core ? [this.close(this.core, this.contextState.control)] : []),
      ...parkedSessions.map((parked) => {
        clearTimeout(parked.disposalTimer);
        parked.core.off("change", parked.onSessionChange);
        return this.close(parked.core, parked.control);
      }),
    ]);
  }

  private report(operation: string, error: unknown) {
    const session = this.core?.conversation.id;
    if (this.options.reportError)
      this.options.reportError(operation, error, session);
    else
      console.error(
        `[${operation}${session ? ` session ${session}` : ""}] ${errorMessage(error)}`,
      );
  }

  private guarded = (operation: string, work: () => unknown) => {
    runReportingErrors(work, (error) => this.report(operation, error));
  };

  private setLocale(locale: Locale) {
    this.core.store.setPreference("locale", locale);
    this.contextState.ownership.setLocale(locale);
  }

  private async applyLocale(locale: Locale) {
    if (this.contextState.locale === locale || this.contextState.isStopping)
      return;
    this.contextState.locale = locale;
    if (this.core && variants("state.idle").includes(this.core.notice))
      this.core.notice = t("state.idle");
    this.schedule();
    if (this.contextState.isInstallationStateRequested)
      await this.refreshAgentConnections();
  }

  private backgroundWorkspace(input: Omit<BackgroundInput, "prompt">) {
    return sessionSupervision.backgroundWorkspace(
      this.sessionSupervisionContext,
      input,
    );
  }

  private startBackground(input: BackgroundInput): Promise<BackgroundResult> {
    return sessionSupervision.startBackground(
      this.sessionSupervisionContext,
      input,
    );
  }

  private close(core: Coordinator, control: ControlServer): Promise<void> {
    return close(this.sessionSupervisionContext, core, control);
  }

  closeRequest(): boolean {
    return sessionSupervision.closeRequest(this.sessionSupervisionContext);
  }

  private open(
    path: string,
    resume: "last" | "new" | (string & {}),
    focus?: string,
  ): Promise<void> {
    return sessionSupervision.open(
      this.sessionSupervisionContext,
      path,
      resume,
      focus,
    );
  }

  private swap(
    path: string,
    resume: "last" | "new" | (string & {}),
    focus?: string,
  ) {
    return swap(this.sessionSupervisionContext, path, resume, focus);
  }

  private deriveSession(
    input: Parameters<Commands["sessionDerive"]>[0],
  ): Promise<{ id: string }> {
    return sessionSupervision.deriveSession(
      this.sessionSupervisionContext,
      input,
    );
  }

  private duplicateSession(id: string): Promise<{ id: string }> {
    return sessionSupervision.duplicateSession(
      this.sessionSupervisionContext,
      id,
    );
  }

  private validateSessionName(requestedName: string): string {
    return sessionSupervision.validateSessionName(
      this.sessionSupervisionContext,
      requestedName,
    );
  }

  private requireSessionFolderId(id: string): string {
    return sessionSupervision.requireSessionFolderId(
      this.sessionSupervisionContext,
      id,
    );
  }

  setFocused(focused: boolean): void {
    return focusNotifications.setFocused(
      this.focusNotificationsContext,
      focused,
    );
  }

  private isBusy(core: Coordinator): boolean {
    return focusNotifications.isBusy(this.focusNotificationsContext, core);
  }

  private workStartedAt(core: Coordinator): string {
    return focusNotifications.workStartedAt(
      this.focusNotificationsContext,
      core,
    );
  }

  private recordFinished(id: string, unseen: boolean): void {
    return focusNotifications.recordFinished(
      this.focusNotificationsContext,
      id,
      unseen,
    );
  }

  private markSeen(id: string): void {
    return focusNotifications.markSeen(this.focusNotificationsContext, id);
  }

  private rememberState(core: Coordinator): void {
    return focusNotifications.rememberState(
      this.focusNotificationsContext,
      core,
    );
  }

  private onSessionChange = () =>
    this.guarded("session change", () => {
      this.checkNotifications(this.core);
      this.schedule();
    });

  private get notifications() {
    return this.core?.store.preference(notificationsKey) !== "0";
  }

  private checkNotifications(core?: Coordinator): void {
    if (!core || core.closing) return;
    return focusNotifications.checkNotifications(
      this.focusNotificationsContext,
      core,
    );
  }

  private sessionRevision() {
    return sessionsRevisionNow();
  }

  sessionList(workspaceId?: string): SessionSummary[] {
    return sessionProjection.sessionList(
      this.sessionProjectionContext,
      workspaceId,
    );
  }

  private sessionsDelta(reset: boolean): SessionsDelta | undefined {
    return sessionProjection.sessionsDelta(
      this.sessionProjectionContext,
      reset,
    );
  }

  private schedule = () => {
    if (
      this.contextState.isStopping ||
      !this.contextState.isPageListening ||
      this.pushTimer
    )
      return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.guarded("snapshot", () => this.push());
    }, 32);
  };

  private snapshotDelta(snapshot: Snapshot): SnapshotDelta | undefined {
    return sessionProjection.snapshotDelta(
      this.sessionProjectionContext,
      snapshot,
    );
  }

  private push(): void {
    return sessionProjection.push(this.sessionProjectionContext);
  }

  snapshot(full = true): Snapshot {
    return buildSessionSnapshot(this.sessionProjectionContext, full);
  }

  private themeSnapshot(): ThemeSnapshot {
    return themeSnapshot(
      this.core.store,
      this.isWelcomeScreen ? undefined : this.core.conversation.workspace.id,
    );
  }

  private transcript(): TranscriptDelta {
    return sessionProjection.transcript(this.sessionProjectionContext);
  }

  async resyncTranscript(): Promise<void> {
    await this.contextState.swapQueue;
    this.contextState.shouldResetTranscript = true;
    this.push();
  }

  private connectedEngines(): EngineId[] {
    return hostWindow.connectedEngines(this.hostWindowContext);
  }

  private checkUpdates(announce = false): Promise<void> {
    return hostWindow.checkUpdates(this.hostWindowContext, announce);
  }

  blocksAppUpdate(): boolean {
    return (
      this.contextState.unsavedFileCount > 0 ||
      hostWindow.hasBusySession(this.hostWindowContext)
    );
  }

  private startPeriodicUpdateCheck(): void {
    this.updateCheckTimer ??= setInterval(
      () => this.guarded("check updates", () => this.checkUpdates()),
      UPDATE_CHECK_INTERVAL_MS,
    );
    this.updateCheckTimer.unref();
  }

  private engineBusy(engine: EngineId): boolean {
    return hostWindow.engineBusy(this.hostWindowContext, engine);
  }

  private refreshAgentConnections(): Promise<void> {
    return hostWindow.refreshAgentConnections(this.hostWindowContext);
  }

  private refreshRtk(): Promise<RtkStatus> {
    return hostWindow.refreshRtk(this.hostWindowContext);
  }

  private toast(kind: "info" | "error", text: string): void {
    return hostWindow.toast(this.hostWindowContext, kind, text);
  }

  private runCommand(work: () => unknown): void {
    return hostWindow.runCommand(this.hostWindowContext, work);
  }

  private showModal(modal: Modal | null): void {
    return hostWindow.showModal(this.hostWindowContext, modal);
  }

  private async startSession(projectPath: string, firstMessage: string): Promise<void> {
    await this.handlers.sessionNew({ path: projectPath });
    if (!firstMessage) return;
    const draft = { draft: firstMessage, attachments: [] };
    const destination = this.core;
    const recordedBefore = destination.lastRecordedPromptId;
    const accepted = await this.submitUserMessage(firstMessage, draft);
    if (accepted || destination.lastRecordedPromptId !== recordedBefore) return;
    returnDraftTo(destination, { core: this.core, options: this.options }, { text: firstMessage, attachments: [] });
  }

  private runSlashCommand(line: string): Promise<void> {
    return hostWindow.runSlashCommand(this.hostWindowContext, line);
  }

  private openWorkspace(
    path: string,
    resume: "last" | "new" | (string & {}),
    target?: hostWindow.WorkspaceTarget,
  ): Promise<void> {
    return hostWindow.openWorkspace(
      this.hostWindowContext,
      path,
      resume,
      target,
    );
  }

  private recentWorkspaces(): string[] {
    return hostWindow.recentWorkspaces(this.hostWindowContext);
  }

  private currentWorkspaceSource(): string {
    return hostWindow.currentWorkspaceSource(this.hostWindowContext);
  }

  private activeRootPath(): string {
    return hostWindow.activeRootPath(this.hostWindowContext);
  }

  private catalogues = new CatalogueRefresh();
  private refreshModels(
    core: Coordinator,
    engine: EngineId,
    force = false,
  ): Promise<boolean> {
    return hostWindow.refreshModels(
      this.hostWindowContext,
      core,
      engine,
      force,
    );
  }

  private pickerModels(
    core: Coordinator,
    engine: EngineId,
    models = core.cachedModels(engine),
  ): ModelOption[] {
    return hostWindow.pickerModels(
      this.hostWindowContext,
      core,
      engine,
      models,
    );
  }

  remoteCall(request: RemoteRequest): Promise<unknown> {
    return remoteDispatch.remoteCall(this.remoteDispatchContext, request);
  }

  private project(id?: string) {
    const workspace = this.core.conversation.workspace;
    const root = workspace.folders.find(
      (root) => root.id === (id ?? workspace.activeRootId),
    );
    if (!root?.available) throw new Error(t("workspace.activeUnavailable"));
    return root;
  }

  private async submitUserMessage(
    text: string,
    editable?: Pick<QueuedMessage, "draft" | "attachments">,
  ) {
    const core = this.core;
    try {
      if (this.isWelcomeScreen) throw new Error(t("host.noFolder"));
      if (this.contextState.pendingSettings?.core === core)
        throw new Error(t("core.waitSwitch"));
      if (core.store.isSessionArchived(core.conversation.id))
        core.store.setSessionArchived(core.conversation.id, false);
      core.store.setSessionSnoozed(core.conversation.id, false);
      const isDrawingCommand =
        !editable?.attachments?.length &&
        this.whiteboard.interceptDrawingCommand(editable?.draft ?? text);
      if (!isDrawingCommand) return await core.submitMessage(text, editable);
      core.log(core.main, text, "user");
      core.announce(t("whiteboard.requested"));
      return true;
    } catch (error) {
      this.toast("error", errorMessage(error));
      return false;
    }
  }

  private configure(
    core: Coordinator,
    requestedSettings: CommandInput<"configure">,
  ) {
    if (requestedSettings.engine) requireEngine(requestedSettings.engine);
    const queuedSettings =
      this.contextState.pendingSettings?.core === core
        ? this.contextState.pendingSettings.settings
        : {};
    const currentEngine =
      queuedSettings.engine ??
      core.switchTarget?.engine ??
      core.conversation.engine;
    const settings =
      requestedSettings.engine && requestedSettings.engine !== currentEngine
        ? {
            ...requestedSettings,
            mode: requestedSettings.mode ?? queuedSettings.mode,
          }
        : { ...queuedSettings, ...requestedSettings };
    if ("model" in requestedSettings && !("effort" in requestedSettings))
      delete settings.effort;
    if (settings.mode === undefined) delete settings.mode;
    this.contextState.pendingSettings = { core, settings };
    this.schedule();
    this.guarded("configure", () => this.applyPendingSettings(core));
  }

  private async applyPendingSettings(core: Coordinator) {
    if (this.isApplyingPendingSettings) return;
    this.isApplyingPendingSettings = true;
    try {
      while (this.contextState.pendingSettings?.core === core) {
        if (core.switching) {
          await this.waitForEngineSwitch(core);
          continue;
        }
        const { engine, ...settings } =
          this.contextState.pendingSettings.settings;
        this.contextState.pendingSettings = undefined;
        try {
          if (engine && engine !== core.conversation.engine)
            await this.switchEngineWithSettings(core, engine, settings);
          else if (Object.keys(settings).length) await core.configure(settings);
        } catch (error) {
          if (
            (
              this.contextState
                .pendingSettings as HostContextState["pendingSettings"]
            )?.core === core
          )
            this.contextState.pendingSettings = undefined;
          const message = errorMessage(error);
          core.notice = message;
          core.notify();
          if (core === this.core) this.toast("error", message);
        }
      }
    } finally {
      this.isApplyingPendingSettings = false;
      this.schedule();
      const stillPending = this.contextState
        .pendingSettings as HostContextState["pendingSettings"];
      if (stillPending && stillPending.core !== core)
        this.guarded("configure", () =>
          this.applyPendingSettings(stillPending.core),
        );
    }
  }

  private async switchEngineWithSettings(
    core: Coordinator,
    engine: EngineId,
    settings: Omit<CommandInput<"configure">, "engine">,
  ) {
    const { mode, ...remainingSettings } = settings;
    const original = core.conversation;
    const changeAccount = engine !== original.engine && providerEngine(engine) === providerEngine(original.engine);
    if (changeAccount && core.store.transcript(original.id, 1).length) {
      const refusal = core.refusal(engine);
      if (refusal) throw new Error(refusal);
      if (core !== this.core) return;
      await this.openWorkspace(this.currentWorkspaceSource(), "new");
      if (this.core.conversation.workspace.id !== original.workspace.id || this.core === core) return;
      core = this.core;
    }
    await core.switch(engine, mode);
    if (Object.keys(remainingSettings).length)
      await core.configure(remainingSettings);
  }

  private waitForEngineSwitch(core: Coordinator) {
    return new Promise<void>((resolveSwitched) => {
      const resolveOnceSwitched = () => {
        if (core.switching) return;
        core.off("change", resolveOnceSwitched);
        resolveSwitched();
      };
      core.on("change", resolveOnceSwitched);
      resolveOnceSwitched();
    });
  }

  private login(engine: EngineId) {
    return this.agentLogin.open(engine);
  }

  readonly handlers: HostContextPorts["handlers"];

  private primeSnapshot(snapshot: Snapshot) {
    this.contextState.sentKeys.clear();
    this.contextState.sentCollections = {};
    this.contextState.sentNativeAgents = undefined;
    this.snapshotDelta(snapshot);
  }

  private readonly contextPorts = this.createContextPorts();

  private createContextPorts(): HostContextPorts {
    const host = this;
    return {
      get core() {
        return host.core;
      },
      set core(coordinator) {
        host.core = coordinator;
      },
      get notifications() {
        return host.notifications;
      },
      get plugins() {
        return host.plugins;
      },
      set plugins(sessionPlugins) {
        host.plugins = sessionPlugins;
      },
      get options() {
        return host.options;
      },
      get features() {
        return host.features;
      },
      parked: this.parked,
      stopAgent: (actorId) => this.hostPressure.stopAgent(actorId),
      get handlers() {
        return host.handlers;
      },
      get catalogues() {
        return host.catalogues;
      },
      get isWelcomeScreen() {
        return host.isWelcomeScreen;
      },
      set isWelcomeScreen(isWelcome) {
        host.isWelcomeScreen = isWelcome;
      },
      get rtk() {
        return host.rtk;
      },
      set rtk(rtkStatus) {
        host.rtk = rtkStatus;
      },
      activeRootPath: (...parameters) => this.activeRootPath(...parameters),
      backgroundWorkspace: (...parameters) =>
        this.backgroundWorkspace(...parameters),
      get managedTools() {
        return host.sessionFactories.managedTools;
      },
      get registryAgents() {
        return host.sessionFactories.registryAgents;
      },
      checkNotifications: (...parameters) =>
        this.checkNotifications(...parameters),
      checkUpdates: (...parameters) => this.checkUpdates(...parameters),
      closeRequest: (...parameters) => this.closeRequest(...parameters),
      configure: (...parameters) => this.configure(...parameters),
      connectedEngines: (...parameters) => this.connectedEngines(...parameters),
      currentWorkspaceSource: (...parameters) =>
        this.currentWorkspaceSource(...parameters),
      deriveSession: (...parameters) => this.deriveSession(...parameters),
      duplicateSession: (...parameters) => this.duplicateSession(...parameters),
      engineBusy: (...parameters) => this.engineBusy(...parameters),
      startPeriodicUpdateCheck: () => this.startPeriodicUpdateCheck(),
      guarded: this.guarded,
      isBusy: (...parameters) => this.isBusy(...parameters),
      login: (...parameters) => this.login(...parameters),
      isLoggingIn: (engine) => this.agentLogin.isLoggingIn(engine),
      makeControl: (...parameters) => this.sessionFactories.makeControl(...parameters),
      makeCoordinator: (...parameters) => this.sessionFactories.makeCoordinator(...parameters),
      makeAgentConnections: (...parameters) => this.sessionFactories.makeAgentConnections(...parameters),
      markSeen: (...parameters) => this.markSeen(...parameters),
      onSessionChange: this.onSessionChange,
      open: (...parameters) => this.open(...parameters),
      openStore: (...parameters) => this.sessionFactories.openStore(...parameters),
      openWorkspace: (...parameters) => this.openWorkspace(...parameters),
      pickerModels: (...parameters) => this.pickerModels(...parameters),
      primeSnapshot: (...parameters) => this.primeSnapshot(...parameters),
      project: (...parameters) => this.project(...parameters),
      push: (...parameters) => this.push(...parameters),
      recentWorkspaces: (...parameters) => this.recentWorkspaces(...parameters),
      recordFinished: (...parameters) => this.recordFinished(...parameters),
      refreshModels: (...parameters) => this.refreshModels(...parameters),
      refreshAgentConnections: (...parameters) => this.refreshAgentConnections(...parameters),
      refreshRtk: (...parameters) => this.refreshRtk(...parameters),
      rememberState: (...parameters) => this.rememberState(...parameters),
      requireSessionFolderId: (...parameters) =>
        this.requireSessionFolderId(...parameters),
      runCommand: (...parameters) => this.runCommand(...parameters),
      runSlashCommand: (...parameters) => this.runSlashCommand(...parameters),
      startSession: (...parameters) => this.startSession(...parameters),
      schedule: this.schedule,
      sessionList: (...parameters) => this.sessionList(...parameters),
      sessionRevision: (...parameters) => this.sessionRevision(...parameters),
      sessionsDelta: (...parameters) => this.sessionsDelta(...parameters),
      setLocale: (...parameters) => this.setLocale(...parameters),
      showModal: (...parameters) => this.showModal(...parameters),
      snapshot: (...parameters) => this.snapshot(...parameters),
      snapshotDelta: (...parameters) => this.snapshotDelta(...parameters),
      submitUserMessage: (...parameters) =>
        this.submitUserMessage(...parameters),
      swap: (...parameters) => this.swap(...parameters),
      themeSnapshot: (...parameters) => this.themeSnapshot(...parameters),
      toast: (...parameters) => this.toast(...parameters),
      transcript: (...parameters) => this.transcript(...parameters),
      loadEarlierMessages: () => sessionProjection.loadEarlierMessages(this.sessionProjectionContext),
      validateSessionName: (...parameters) =>
        this.validateSessionName(...parameters),
      workStartedAt: (...parameters) => this.workStartedAt(...parameters),
    };
  }

  private readonly sessionSupervisionContext = createSessionSupervisionContext(
    this.contextState,
    this.contextPorts,
  );
  private readonly focusNotificationsContext = createFocusNotificationsContext(
    this.contextState,
    this.contextPorts,
  );
  private readonly sessionProjectionContext = createSessionProjectionContext(
    this.contextState,
    this.contextPorts,
  );
  private readonly remoteDispatchContext = createRemoteDispatchContext(
    this.contextState,
    this.contextPorts,
  );
  private readonly hostWindowContext = createHostWindowContext(
    this.contextState,
    this.contextPorts,
  );
}
