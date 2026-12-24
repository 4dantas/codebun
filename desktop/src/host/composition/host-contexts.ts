import { createProjectPanel } from "../commands/project-panel";
import { machineWorkspace } from "../sessions/machine-workspace";
import { MACHINE_WORKSPACE_ID, MACHINE_WORKSPACE_SOURCE } from "../../../../src/domain/workspace-scope";
import type { CatalogueRefresh } from "../../../../src/application/models";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import type { RtkStatus } from "../../../../src/domain/rtk";
import type { LocalCoordinator as Coordinator } from "../../../../src/composition/local-coordinator";
import { loadWorkspace, type SavedWorkspaceFolders } from "../../../../src/adapters/workspace/load";
import { createDerivedConversation } from "../sessions/derived-conversation";
import type { FocusNotificationsContext } from "../windows/focus-notifications";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { HostContextState } from "./host-context-state";
import type { Handlers, HostOptions } from "../ports/host-ports";
import type { HostWindowContext } from "../windows/host-window";
import * as insights from "../services/insights";
import { memoryHandlers } from "../services/memory";
import { modelProfileHandlers } from "../sessions/models";
import type { RemoteDispatchContext } from "../commands/remote-dispatch";
import { projectsInSpace } from "../sessions/host-projects";
import { searchSessions } from "../workspace/search";
import type { SessionProjectionContext } from "../sessions/session-projection";
import type { SessionSupervisionContext } from "../sessions/session-supervision";
import { projectIdAt } from "../sessions/host-projects";

export interface HostContextPorts {
  core: Coordinator;
  readonly notifications: boolean;
  readonly features: HostCommandsContext<Coordinator>["features"];
  readonly parked: SessionSupervisionContext<Coordinator>["parked"];
  plugins: AgentConnections;
  stopAgent(actorId: string): Promise<void>;
  options: HostOptions;
  handlers: Handlers;
  catalogues: CatalogueRefresh;
  isWelcomeScreen: boolean;
  rtk: RtkStatus | undefined;
  themeSnapshot: HostCommandsContext<Coordinator>["themeSnapshot"];
  schedule: HostCommandsContext<Coordinator>["schedule"];
  readonly managedTools: HostCommandsContext<Coordinator>["managedTools"];
  readonly registryAgents: HostCommandsContext<Coordinator>["registryAgents"];
  guarded: HostCommandsContext<Coordinator>["guarded"];
  refreshAgentConnections: HostCommandsContext<Coordinator>["refreshAgentConnections"];
  markSeen: HostCommandsContext<Coordinator>["markSeen"];
  checkUpdates: HostCommandsContext<Coordinator>["checkUpdates"];
  snapshot: HostCommandsContext<Coordinator>["snapshot"];
  primeSnapshot: HostCommandsContext<Coordinator>["primeSnapshot"];
  transcript: HostCommandsContext<Coordinator>["transcript"];
  loadEarlierMessages: HostCommandsContext<Coordinator>["loadEarlierMessages"];
  sessionsDelta: HostCommandsContext<Coordinator>["sessionsDelta"];
  runCommand: HostCommandsContext<Coordinator>["runCommand"];
  runSlashCommand: HostCommandsContext<Coordinator>["slash"];
  startSession: HostWindowContext<Coordinator>["startSession"];
  submitUserMessage: HostCommandsContext<Coordinator>["submitUserMessage"];
  toast: HostCommandsContext<Coordinator>["toast"];
  configure: HostCommandsContext<Coordinator>["configure"];
  refreshModels: HostCommandsContext<Coordinator>["refreshModels"];
  pickerModels: HostCommandsContext<Coordinator>["pickerModels"];
  connectedEngines: HostCommandsContext<Coordinator>["connectedEngines"];
  engineBusy: HostCommandsContext<Coordinator>["engineBusy"];
  startPeriodicUpdateCheck: HostCommandsContext<Coordinator>["startPeriodicUpdateCheck"];
  login: HostCommandsContext<Coordinator>["login"];
  isLoggingIn: HostCommandsContext<Coordinator>["isLoggingIn"];
  project: HostCommandsContext<Coordinator>["project"];
  setLocale: HostCommandsContext<Coordinator>["setLocale"];
  activeRootPath: HostCommandsContext<Coordinator>["activeRootPath"];
  refreshRtk: HostCommandsContext<Coordinator>["refreshRtk"];
  sessionList: HostCommandsContext<Coordinator>["sessionList"];
  openWorkspace: HostCommandsContext<Coordinator>["openWorkspace"];
  currentWorkspaceSource: HostCommandsContext<Coordinator>["currentWorkspaceSource"];
  deriveSession: HostCommandsContext<Coordinator>["deriveSession"];
  duplicateSession: HostCommandsContext<Coordinator>["duplicateSession"];
  validateSessionName: HostCommandsContext<Coordinator>["validSessionName"];
  requireSessionFolderId: HostCommandsContext<Coordinator>["existingFolderId"];
  recentWorkspaces: HostCommandsContext<Coordinator>["recentWorkspaces"];
  backgroundWorkspace: SessionSupervisionContext<Coordinator>["backgroundWorkspace"];
  swap: SessionSupervisionContext<Coordinator>["swap"];
  openStore: SessionSupervisionContext<Coordinator>["openStore"];
  makeAgentConnections: SessionSupervisionContext<Coordinator>["makeAgentConnections"];
  makeCoordinator: SessionSupervisionContext<Coordinator>["makeCoordinator"];
  makeControl: SessionSupervisionContext<Coordinator>["makeControl"];
  rememberState: SessionSupervisionContext<Coordinator>["rememberState"];
  onSessionChange: SessionSupervisionContext<Coordinator>["onSessionChange"];
  recordFinished: SessionSupervisionContext<Coordinator>["recordFinished"];
  checkNotifications: SessionSupervisionContext<Coordinator>["checkNotifications"];
  showModal: SessionSupervisionContext<Coordinator>["showModal"];
  push: SessionSupervisionContext<Coordinator>["push"];
  snapshotDelta: SessionProjectionContext<Coordinator>["delta"];
  sessionRevision: SessionProjectionContext<Coordinator>["sessionRevision"];
  workStartedAt: SessionProjectionContext<Coordinator>["workStartedAt"];
  isBusy: HostWindowContext<Coordinator>["isBusy"];
  closeRequest: HostWindowContext<Coordinator>["closeRequest"];
  open: HostWindowContext<Coordinator>["open"];
}

export function createCommandsContext(
  sessionState: HostContextState,
  host: HostContextPorts,
  wakeMemory: () => void,
): HostCommandsContext<Coordinator> {
  return {
    spaces: sessionState.spaces,
    liveSessions: () => sessionState.ownership.liveSessions(),
    localCommands: {
      ...modelProfileHandlers(() => host.core.store),
      ...memoryHandlers(() => host.core, wakeMemory),
      stopHeaviestAgent: ({ actorId }) => void host.stopAgent(String(actorId)),
      insightsLoad: ({ id }) =>
        insights.savedInsights(host.core.store, String(id).slice(0, 200)),
      insightsAnalyze: ({ id }) =>
        insights.analyze(host.core.store, String(id).slice(0, 200)),
      insightsRead: ({ id }) =>
        insights.read(host.core, String(id).slice(0, 200), sessionState.locale),
      searchSessions: ({ query, offset }) =>
        searchSessions(
          host.core.store,
          [MACHINE_WORKSPACE_ID, ...projectsInSpace(host.core, sessionState.spaces)],
          query,
          offset,
        ),
    },
    get handlers() {
      return host.handlers;
    },
    get plugins() {
      return host.plugins;
    },
    get features() {
      return host.features;
    },
    themeSnapshot: host.themeSnapshot,
    get core() {
      return host.core;
    },
    get isWelcomeScreen() {
      return host.isWelcomeScreen;
    },
    schedule: host.schedule,
    get managedTools() {
      return host.managedTools;
    },
    get registryAgents() {
      return host.registryAgents;
    },
    get terminals() {
      return sessionState.terminals;
    },
    guarded: host.guarded,
    get options() {
      return host.options;
    },
    refreshAgentConnections: host.refreshAgentConnections,
    get remote() {
      return sessionState.remote;
    },
    get maintenance() {
      return sessionState.maintenance;
    },
    get swapQueue() {
      return sessionState.swapQueue;
    },
    get isPageListening() {
      return sessionState.isPageListening;
    },
    set isPageListening(isListening) {
      sessionState.isPageListening = isListening;
    },
    markSeen: host.markSeen,
    get shouldResetTranscript() {
      return sessionState.shouldResetTranscript;
    },
    set shouldResetTranscript(shouldReset) {
      sessionState.shouldResetTranscript = shouldReset;
    },
    get unsavedFileCount() {
      return sessionState.unsavedFileCount;
    },
    set unsavedFileCount(unsavedCount) {
      sessionState.unsavedFileCount = unsavedCount;
    },
    setEditorSnapshot(snapshot) {
      sessionState.editorSnapshot = snapshot;
    },
    get hasAskedForUpdates() {
      return sessionState.hasAskedForUpdates;
    },
    set hasAskedForUpdates(hasAsked) {
      sessionState.hasAskedForUpdates = hasAsked;
    },
    checkUpdates: host.checkUpdates,
    get appUpdate() {
      return sessionState.appUpdate;
    },
    get voice() {
      return sessionState.voice;
    },
    get btw() {
      return sessionState.btw;
    },
    snapshot: host.snapshot,
    primeSnapshot: host.primeSnapshot,
    transcript: host.transcript,
    loadEarlierMessages: host.loadEarlierMessages,
    sessionsDelta: host.sessionsDelta,
    runCommand: host.runCommand,
    slash: host.runSlashCommand,
    submitUserMessage: host.submitUserMessage,
    get pendingSettings() {
      return sessionState.pendingSettings;
    },
    toast: host.toast,
    get pendingModalChoice() {
      return sessionState.pendingModalChoice;
    },
    configure: host.configure,
    refreshModels: host.refreshModels,
    pickerModels: host.pickerModels,
    get parked() {
      return host.parked;
    },
    connectedEngines: host.connectedEngines,
    engineBusy: host.engineBusy,
    startPeriodicUpdateCheck: host.startPeriodicUpdateCheck,
    get isInstallationStateRequested() {
      return sessionState.isInstallationStateRequested;
    },
    login: host.login,
    isLoggingIn: host.isLoggingIn,
    project: host.project,
    get locale() {
      return sessionState.locale;
    },
    setLocale: host.setLocale,
    activeRootPath: host.activeRootPath,
    refreshRtk: host.refreshRtk,
    get workspaceFiles() {
      return sessionState.workspaceFiles;
    },
    sessionList: host.sessionList,
    openWorkspace: host.openWorkspace,
    currentWorkspaceSource: host.currentWorkspaceSource,
    deriveSession: host.deriveSession,
    duplicateSession: host.duplicateSession,
    validSessionName: host.validateSessionName,
    existingFolderId: host.requireSessionFolderId,
    recentWorkspaces: host.recentWorkspaces,
    get containers() {
      return sessionState.containers;
    },
  };
}

export function createSessionSupervisionContext(
  sessionState: HostContextState,
  host: HostContextPorts,
): SessionSupervisionContext<Coordinator> {
  const readingStore = <Answer>(read: (store: ReturnType<typeof host.openStore>) => Answer) => {
    const store = host.openStore();
    try {
      return read(store);
    } finally {
      store.close();
    }
  };
  const savedFolders: SavedWorkspaceFolders = {
    savedWorkspaceFolders: (workspaceId) =>
      readingStore((store) => store.savedWorkspaceFolders(workspaceId)),
    hasImportedWorkspaceFile: (workspaceId) =>
      readingStore((store) => store.hasImportedWorkspaceFile(workspaceId)),
    importWorkspaceFile: (workspaceId, declaredFolders) =>
      readingStore((store) => store.importWorkspaceFile(workspaceId, declaredFolders)),
  };
  return {
    spaces: sessionState.spaces,
    loadWorkspace(path, options) {
      if (path === MACHINE_WORKSPACE_SOURCE) return Promise.resolve(machineWorkspace(host.options.statePath));
      return loadWorkspace(path, {
        ...options,
        savedFolders,
        workspaceIdAt: (source) => readingStore((store) => projectIdAt(store, source)),
      });
    },
    backgroundWorkspace: host.backgroundWorkspace,
    swap: host.swap,
    deriveConversation: createDerivedConversation,
    beforeReopening: (store, id) => sessionState.voice.reopening(store, id),
    get core() {
      return host.core;
    },
    set core(session) {
      host.core = session;
    },
    get parked() {
      return host.parked;
    },
    get ownership() {
      return sessionState.ownership;
    },
    get shutdowns() {
      return sessionState.shutdowns;
    },
    guarded: host.guarded,
    get stopping() {
      return sessionState.isStopping;
    },
    set stopping(isStopping) {
      sessionState.isStopping = isStopping;
    },
    get plugins() {
      return host.plugins;
    },
    set plugins(plugins) {
      host.plugins = plugins;
    },
    get swapQueue() {
      return sessionState.swapQueue;
    },
    set swapQueue(pendingSwap) {
      sessionState.swapQueue = pendingSwap;
    },
    openStore: host.openStore,
    makeAgentConnections: host.makeAgentConnections,
    makeCoordinator(...parameters) {
      const session = host.makeCoordinator(...parameters);
      if (session.conversation.workspace.id !== MACHINE_WORKSPACE_ID)
        session.projectPanel = createProjectPanel(session, sessionState);
      return session;
    },
    makeControl: host.makeControl,
    rememberState: host.rememberState,
    schedule: host.schedule,
    get closingCores() {
      return sessionState.closingCores;
    },
    get workingSince() {
      return sessionState.workingSince;
    },
    get swapsInProgress() {
      return sessionState.swapsInProgress;
    },
    set swapsInProgress(swapCount) {
      sessionState.swapsInProgress = swapCount;
    },
    get voice() {
      return sessionState.voice;
    },
    get btw() {
      return sessionState.btw;
    },
    onSessionChange: host.onSessionChange,
    get control() {
      return sessionState.control;
    },
    set control(controlServer) {
      sessionState.control = controlServer;
    },
    currentWorkspaceSource: host.currentWorkspaceSource,
    recordFinished: host.recordFinished,
    checkNotifications: host.checkNotifications,
    toast: host.toast,
    get editorSnapshot() {
      return sessionState.editorSnapshot;
    },
    get unsavedFileCount() {
      return sessionState.unsavedFileCount;
    },
    set unsavedFileCount(unsavedCount) {
      sessionState.unsavedFileCount = unsavedCount;
    },
    get options() {
      return host.options;
    },
    get locale() {
      return sessionState.locale;
    },
    get isWelcomeScreen() {
      return host.isWelcomeScreen;
    },
    set isWelcomeScreen(isWelcome) {
      host.isWelcomeScreen = isWelcome;
    },
    get features() {
      return host.features;
    },
    markSeen: host.markSeen,
    refreshModels: host.refreshModels,
    get shouldResetTranscript() {
      return sessionState.shouldResetTranscript;
    },
    set shouldResetTranscript(shouldReset) {
      sessionState.shouldResetTranscript = shouldReset;
    },
    get workspaceFiles() {
      return sessionState.workspaceFiles;
    },
    showModal: host.showModal,
    get isInstallationStateRequested() {
      return sessionState.isInstallationStateRequested;
    },
    refreshAgentConnections: host.refreshAgentConnections,
    get isPageListening() {
      return sessionState.isPageListening;
    },
    push: host.push,
  };
}

export function createFocusNotificationsContext(
  sessionState: HostContextState,
  host: HostContextPorts,
): FocusNotificationsContext<Coordinator> {
  return {
    get focused() {
      return sessionState.isWindowFocused;
    },
    set focused(isFocused) {
      sessionState.isWindowFocused = isFocused;
    },
    get workingSince() {
      return sessionState.workingSince;
    },
    get finished() {
      return sessionState.finishedConversations;
    },

    get watched() {
      return sessionState.notificationWatches;
    },
    get core() {
      return host.core;
    },
    get notifications() {
      return host.notifications;
    },
    get notificationSink() {
      return host.options.notifications;
    },
  };
}

export function createSessionProjectionContext(
  sessionState: HostContextState,
  host: HostContextPorts,
): SessionProjectionContext<Coordinator> {
  return {
    spaces: sessionState.spaces,
    snapshot: host.snapshot,
    delta: host.snapshotDelta,
    transcript: host.transcript,
    get core() {
      return host.core;
    },
    get notifications() {
      return host.notifications;
    },
    sessionRevision: host.sessionRevision,
    heldElsewhere: (id, local) =>
      sessionState.ownership.heldElsewhere(id, local),
    get polledForeignRevision() {
      return sessionState.polledForeignRevision;
    },
    get storedSessions() {
      return sessionState.storedSessions;
    },
    set storedSessions(sessionCache) {
      sessionState.storedSessions = sessionCache;
    },
    get parked() {
      return host.parked;
    },
    get finishedConversations() {
      return sessionState.finishedConversations;
    },
    workStartedAt: host.workStartedAt,
    get sentSessionsFingerprint() {
      return sessionState.sentSessionsFingerprint;
    },
    set sentSessionsFingerprint(fingerprint) {
      sessionState.sentSessionsFingerprint = fingerprint;
    },
    get sentSessionRows() {
      return sessionState.sentSessionRows;
    },
    set sentSessionRows(sessionRows) {
      sessionState.sentSessionRows = sessionRows;
    },
    get sentSessionOrder() {
      return sessionState.sentSessionOrder;
    },
    set sentSessionOrder(sessionOrder) {
      sessionState.sentSessionOrder = sessionOrder;
    },
    get sentCollections() {
      return sessionState.sentCollections;
    },
    get sentNativeAgents() {
      return sessionState.sentNativeAgents;
    },
    set sentNativeAgents(nativeAgents) {
      sessionState.sentNativeAgents = nativeAgents;
    },
    get sentKeys() {
      return sessionState.sentKeys;
    },
    get swapsInProgress() {
      return sessionState.swapsInProgress;
    },
    get options() {
      return host.options;
    },
    get voice() {
      return sessionState.voice;
    },
    get pendingSettings() {
      return sessionState.pendingSettings;
    },
    get locale() {
      return sessionState.locale;
    },
    get isWelcomeScreen() {
      return host.isWelcomeScreen;
    },
    pickerModels: host.pickerModels,
    get updates() {
      return sessionState.agentUpdates;
    },
    get appUpdate() {
      return sessionState.appUpdate;
    },
    get plugins() {
      return host.plugins;
    },
    get probes() {
      return sessionState.probes;
    },
    get features() {
      return host.features;
    },
    get rtk() {
      return host.rtk;
    },
    get terminals() {
      return sessionState.terminals;
    },
    get btw() {
      return sessionState.btw;
    },
    get patchSummaries() {
      return sessionState.patchSummaries;
    },
    get shouldResetTranscript() {
      return sessionState.shouldResetTranscript;
    },
    set shouldResetTranscript(shouldReset) {
      sessionState.shouldResetTranscript = shouldReset;
    },
    get lastTranscriptRead() {
      return sessionState.lastTranscriptRead;
    },
    set lastTranscriptRead(transcriptRead) {
      sessionState.lastTranscriptRead = transcriptRead;
    },
  };
}

export function createRemoteDispatchContext(
  sessionState: HostContextState,
  host: HostContextPorts,
): RemoteDispatchContext {
  return {
    get swapQueue() {
      return sessionState.swapQueue;
    },
    get core() {
      return host.core;
    },
    get locale() {
      return sessionState.locale;
    },
    get stopping() {
      return sessionState.isStopping;
    },
    snapshot: host.snapshot,
    get handlers() {
      return host.handlers;
    },
    get swapsInProgress() {
      return sessionState.swapsInProgress;
    },
    get isWelcomeScreen() {
      return host.isWelcomeScreen;
    },
    get pendingSettings() {
      return sessionState.pendingSettings;
    },
    project: host.project,
  };
}

export function createHostWindowContext(
  sessionState: HostContextState,
  host: HostContextPorts,
): HostWindowContext<Coordinator> {
  return {
    liveSessions: () => sessionState.ownership.liveSessions(),
    spaces: sessionState.spaces,
    get isPageListening() {
      return sessionState.isPageListening;
    },
    get plugins() {
      return host.plugins;
    },
    get options() {
      return host.options;
    },
    get appUpdate() {
      return sessionState.appUpdate;
    },
    set appUpdate(update) {
      sessionState.appUpdate = update;
    },
    get agentUpdates() {
      return sessionState.agentUpdates;
    },
    set agentUpdates(updates) {
      sessionState.agentUpdates = updates;
    },
    guarded: host.guarded,
    schedule: host.schedule,
    get core() {
      return host.core;
    },
    get parked() {
      return host.parked;
    },
    isBusy: host.isBusy,
    get isInstallationStateRequested() {
      return sessionState.isInstallationStateRequested;
    },
    set isInstallationStateRequested(hasRequested) {
      sessionState.isInstallationStateRequested = hasRequested;
    },
    get probeRun() {
      return sessionState.probeRun;
    },
    set probeRun(probeGeneration) {
      sessionState.probeRun = probeGeneration;
    },
    get probes() {
      return sessionState.probes;
    },
    set probes(probes) {
      sessionState.probes = probes;
    },
    get rtkRun() {
      return sessionState.rtkRun;
    },
    set rtkRun(rtkGeneration) {
      sessionState.rtkRun = rtkGeneration;
    },
    get rtkStatus() {
      return host.rtk;
    },
    set rtkStatus(rtkStatus) {
      host.rtk = rtkStatus;
    },
    readRtkStatus: (root) => host.managedTools.rtk.getTool().status(root),
    get pendingModalChoice() {
      return sessionState.pendingModalChoice;
    },
    set pendingModalChoice(pendingChoice) {
      sessionState.pendingModalChoice = pendingChoice;
    },
    get isWelcomeScreen() {
      return host.isWelcomeScreen;
    },
    set isWelcomeScreen(isWelcome) {
      host.isWelcomeScreen = isWelcome;
    },
    get btw() {
      return sessionState.btw;
    },
    closeRequest: host.closeRequest,
    startSession: host.startSession,
    login: host.login,
    open: host.open,
    get catalogues() {
      return host.catalogues;
    },
    get stopping() {
      return sessionState.isStopping;
    },
    set stopping(isStopping) {
      sessionState.isStopping = isStopping;
    },
    push: host.push,
  };
}
