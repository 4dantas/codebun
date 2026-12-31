import type { GitHubAccountsProblem, GitHubScope, GitHubChoice, GitHubProfile } from "../../../src/domain/github-account";
import type {
  MachineConnection,
  MachineAgentsReport,
  MachineReport,
  VirtualEnvironmentRequest,
} from "./machines";
import type { EnvironmentContext, EnvironmentSetupRequest, EnvironmentLoginRequest, AutomaticExecutorRequest, ExecutorSetupRequest, LocalExecutorReport } from "./local-executor";
import type { McpSessionState } from "../../../src/domain/mcp-status";
import type { ExecutionSnapshot, ExecutionUpdate } from "../../../src/domain/execution-settings";
import type { BrowserFrame, FrameRequest, ControlRequest, InputRequest } from "../../../src/ports/live-browser";
import type { ExtensionRepository, RepositoryDocument } from "../../../src/domain/extension-metadata";
import type { SkillCatalogQuery, SkillCatalogPage, SkillPreview, SkillPreviewInput } from "../../../src/domain/skill-catalog";
import type { PromptCommands } from "./prompt-learning";
import type { DocumentCommands } from "./document-commands";
import type { MemoryCommands } from "./memory";
import type { SecretCommands } from "./secrets";
import type { AutopilotCommands, AutopilotSetup } from "./autopilot";
import type { AutopilotState } from "../../../src/domain/autopilot/types";
import type { ComputerControlCommands } from "./computer-control";
import type { ComputerControlState } from "../../../src/domain/computer-control/types";
import type { BrowserStatus, CodegraphStatus } from "../../../src/domain/managed-tools";
import type {
  AgentUsage,
  Attachment,
  Availability,
  ChangeSet,
  Conversation,
  Delegation,
  EngineId,
  GoalState,
  GoalStep,
  GoalStepStatus,
  Message,
  Mode,
  ModelOption,
  NativeAgent,
  Permission,
  PermissionAnswer,
  PlanProposal,
  QueuedMessage,
  Task,
  ToolStep,
  Usage,
} from "../../../src/domain/types";
import type { LearningMode } from "../../../src/domain/models/types";
import type { LoginRequest } from "../../../src/domain/authentication";
import type { AgentUpdate, AppUpdate } from "../../../src/domain/updates";
import type { Limits } from "../../../src/domain/limits";
import type { AgentConnectionStatus } from "../../../src/domain/agent-connections";
import type { RegistryAgentListing, RegistryCatalogue } from "../../../src/domain/agent-registry";
import type { FeatureManifest } from "../features/api/manifest";
import type { RtkStatus } from "../../../src/domain/rtk";
import type { ProfiledModel } from "../../../src/domain/models/types";
import type { SavedInsights } from "../../../src/domain/insights";
import type { AgentSessionResources } from "../../../src/domain/agent-profile";
import type {
  CuratedMcp,
  ManagedMcp,
  ManagedMcpInput,
  ManagedSkill,
  DiscoveredMcp,
  McpRegistryTestResult,
  McpSignIn,
  McpWarning,
} from "../../../src/domain/mcp-registry";
import type { ExtensionId, ExtensionInstallResult, IconPackSnapshot } from "./extensions";
import type { ThemeId, ThemeScope, ThemeSnapshot } from "./themes";
import type { VoiceSettings } from "../../../src/domain/voice";
import type { Locale } from "../../../src/i18n";
import type { ContainerEngine, ContainerInventory, ProjectCommands } from "./projects";
import type { RemoteStatus } from "./remote";
import type { ReviewPatch } from "../../../src/domain/workspace-files";

export type { FileEntry, Preview } from "../../../src/domain/workspace-files";
export type {
  AgentConnectionStatus,
  AgentUsage,
  Attachment,
  Availability,
  Conversation,
  CuratedMcp,
  Delegation,
  EngineId,
  GoalState,
  GoalStep,
  GoalStepStatus,
  Limits,
  Locale,
  LoginRequest,
  ManagedMcp,
  ManagedSkill,
  Message,
  Mode,
  ModelOption,
  NativeAgent,
  Permission,
  PermissionAnswer,
  PlanProposal,
  QueuedMessage,
  RtkStatus,
  Task,
  Usage,
};
export type {
  ToolStep,
  ToolKind,
  TaskState,
  UsageWindow,
  Workspace,
  RootFolder,
  ChangeSet,
} from "../../../src/domain/types";

export interface TerminalInfo {
  id: string;
  title: string;
  kind: "shell" | "login" | "setup" | "command";
  rootId?: string;
  cwd?: string;
  commandId?: string;
  commandExitCode?: number;
  engine?: EngineId;
  hidden?: boolean;
  exitCode?: number;
}

export type TaskSummary = Task & { liveBrowser?: boolean };

export interface Snapshot {
  revision: number;
  version: string;
  locale: Locale;
  notificationsEnabled: boolean;
  welcome: boolean;
  conversation: Conversation;
  sessionState?: SessionState;
  failedBackgroundSessions?: string[];
  principal: {
    id: string;
    liveDesktop?: boolean;
    machineName?: string;
    engine: EngineId;
    model?: string;
    effort?: string;
    state: string;
    busy: boolean;
    startedAt?: number;
  };
  model?: ModelOption;
  modelCatalogue?: { engine: EngineId; models: ModelOption[] };
  goal?: GoalState;
  planProposal?: PlanProposal;
  tasks: TaskSummary[];
  nativeAgents: NativeAgent[];
  activity: Record<string, ToolStep & { at: number }>;
  permissions: Permission[];
  queue: QueuedMessage[];
  queuePaused: boolean;
  loginRequests: LoginRequest[];
  notice: string;
  delegation: Delegation;
  autoDelegate: boolean;
  routingLearning: LearningMode;
  autoEscalate: boolean;
  reviewDeliveries: boolean;
  sessionAutoArchiveDays: number;
  updates: AgentUpdate[];
  appUpdate: AppUpdate | null;
  availability: { space?: Availability; workspace: Availability; session?: Availability; agents: EngineId[] };
  limits: Limits;
  limitRange: Record<keyof Limits, { min: number; max: number }>;
  plan: string;
  switching: boolean;
  switchTarget?: {
    engine: EngineId;
    mode: Mode;
    model?: string;
    effort?: string;
    ultracode?: boolean;
  };
  usage: Record<string, Usage>;
  usageReports: AgentUsage[];
  usageLoading: boolean;
  plugins: AgentConnectionStatus[];
  features: Record<string, boolean>;
  featureManifests?: FeatureManifest[];
  execution?: ExecutionSnapshot;
  themes?: ThemeSnapshot;
  iconPacks?: IconPackSnapshot;
  rtk?: RtkStatus;
  background: BackgroundSession[];
  terminals: TerminalInfo[];
  voice: VoiceState;
  sideConversation?: import("./btw").BtwState;
  canControlComputer?: boolean;
  computerControl?: ComputerControlState;
  autopilotScreens: AutopilotState[];
  autopilotSetup?: AutopilotSetup;
  canUseAutopilot: boolean;
  draft: { text: string; attachments: Attachment[] };
  projects: ProjectSummary[];
  projectSpaces?: {
    githubLogins?: Record<string, string>;
    selectedId: string;
    currentId: string;
    spaces: (ProjectSpace & { workspaceIds: string[]; waiting: boolean; canOpen: boolean })[];
  };
}

import type { ProjectSpace } from "../../../src/domain/project-space";
export type { ProjectSpace };

export interface ProjectSummary {
  path: string;
  workspaceId: string;
  name: string;
  archived: boolean;
  current: boolean;
  missing?: boolean;
}

export interface ProjectFolder {
  id: string;
  name: string;
  path: string;
  available: boolean;
  primary: boolean;
  removable: boolean;
}

export interface VoiceState {
  kokoro?: { installed: boolean; downloadBytes: number; speakers: string[] };
  supported: boolean;
  installed: boolean;
  canDictate: boolean;
  downloadBytes: number;
  installing?: number;
  dictation?: "starting" | "recording" | "transcribing";
  call?: {
    state: "connecting" | "listening" | "transcribing" | "thinking" | "speaking";
    muted: boolean;
    answeredAt?: number;
    agent: { engine: EngineId; model?: string };
    task?: { id: string; name: string };
  };
  callAgent?: { engine: EngineId; model?: string; effort?: string };
}

export type { VoiceSettings };

export type SessionState = "idle" | "running" | "waiting" | "finished" | "failed";

export interface BackgroundSession {
  workspaceId: string;
  id: string;
  title: string;
  engine: EngineId;
  workspace: string;
  waiting: boolean;
  state?: "running" | "waiting";
  startedAt?: string;
  updatedAt?: string;
}

export type SnapshotDelta = { [K in keyof Snapshot]?: Snapshot[K] | null } & {
  taskUpdates?: TaskSummary[];
  usageUpdates?: Record<string, Snapshot["usage"][string] | null>;
};

export interface TranscriptAppend {
  id: number;
  text: string;
}

export interface TranscriptDelta {
  conversationId: string;
  reset: boolean;
  rows: (Message & { mentions?: { name: string; text: string; machineKind?: string }[] })[];
  firstVisibleMessageId?: number;
  sequence?: number;
  appends?: TranscriptAppend[];
  hasEarlier?: boolean;
}

export interface ModalView {
  id: string;
  replaceId?: string;
  kind?: "usage" | "work" | "agent" | "menu" | "attachment" | "orchestrator" | "file";
  title: string;
  text?: string;
  path?: string;
  choices?: {
    name: string;
    description?: string;
    value: string;
    busy?: boolean;
  }[];
  selectedValue?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  engine: EngineId;
  createdAt: string;
  current: boolean;
  heldElsewhere: boolean;
  folder?: string;
  project?: string;
  running?: boolean;
  waiting?: boolean;
  state?: SessionState;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  unseen?: boolean;
  starred?: boolean;
  archived?: boolean;
  snoozed?: boolean;
  snoozedUntil?: string;
  needsYou?: boolean;
}

export type SnoozeDuration = "hour" | "tomorrow" | "week";
export const sessionAutoArchiveDayChoices = [0, 7, 14, 30, 90] as const;

export type HostPressureKind = "memory" | "cpu" | "io";
export type HostPressureSeverity = "warning" | "critical";

export interface HostPressure {
  kinds: HostPressureKind[];
  severity: HostPressureSeverity;
  memoryAvailableBytes: number | null;
  memoryTotalBytes: number | null;
  heaviestAgent: {
    actorId: string;
    sessionId: string;
    name: string;
    engine: EngineId;
    model?: string;
    memoryBytes: number;
    cpuPercent: number;
  } | null;
}

export interface SessionsDelta {
  workspaceId: string;
  reset: boolean;
  ids: string[];
  rows: SessionSummary[];
}

export interface NativeAgentAddress {
  conversationId: string;
  actorId: string;
  id: string;
}

export interface TaskDetail {
  task: Task;
  messages: Message[];
}

export interface ChatCheckpoint {
  ref: string; number: number; createdAt: string;
  rootId: string; rootName: string; messageId?: number; undoesRestore?: boolean;
}

export interface StorageReport {
  sizes: Record<"database" | "worktrees" | "voice" | "codegraph" | "lightpanda" | "clipboard" | "processes", number>;
  last?: { at: string; bytes: number };
}

export interface StorageMaintenance extends StorageReport {
  phase: "idle" | "waiting" | "retention" | "details" | "vacuum" | "reclaim" | "checkpoint" | "files" | "failed";
  progress?: number;
}

export interface ConversationResource {
  kind: "file" | "page";
  target: string;
  line?: number;
}

export interface Commands extends AutopilotCommands, ComputerControlCommands, MemoryCommands, SecretCommands, DocumentCommands, PromptCommands {
  editorState(input: {
    path: string | null;
    line?: number;
    column?: number;
    selection?: { startLine: number; endLine: number; text: string };
    openPaths: string[];
    unsavedPaths: string[];
  }): null;
  storageMaintenance(input?: { clean: true }): StorageMaintenance;
  remoteStatus(): RemoteStatus;
  remoteStart(input: { address: string }): RemoteStatus;
  remoteStop(): RemoteStatus;
  ready(): { snapshot: Snapshot; transcript: TranscriptDelta; sessions?: SessionsDelta };

  submit(input: { text: string; attachments?: Attachment[]; keepDraft?: boolean }): void;
  steer(input: { text: string }): void;
  openSideConversation(): void;
  askSideConversation(input: { question: string }): void;
  setSideConversationModel(input: { model: string }): void;
  closeSideConversation(): void;
  stopSessionWork(): void;
  stopHeaviestAgent(input: { actorId: string }): void;
  conversationResources(input: { conversationId: string }): { outputs: ConversationResource[]; attachments: ConversationResource[] };
  checkpointList(input: { messageId?: number }): ChatCheckpoint[];
  checkpointReview(input: { ref: string; rootId: string }): ReviewPatch & { truncated: boolean };
  checkpointRestore(input: { ref: string; rootId: string }): { status: string; backup: { ref: string }; error?: string; warning?: string };
  saveDraft(input: { conversationId?: string; text: string; attachments: Attachment[] }): void;
  answerPermission(input: { id: string; answer: PermissionAnswer }): void;
  queueRemove(input: { id: string }): boolean;
  queueSendNow(input: { id: string }): void;
  queueResume(): void;
  loadEarlierMessages(): void;
  goalAction(input: { action: "pause" | "resume" | "remove" | "new" }): void;
  planDecision(input: { proposalId: string; mode: "auto" | "goal" | "stay"; objective?: string; execute?: boolean }): void;
  modalChoose(input: { id: string; choiceValue: string }): void;

  configure(input: {
    engine?: EngineId;
    mode?: Mode;
    model?: string;
    effort?: string;
    ultracode?: boolean;
  }): void;
  models(): ModelOption[];
  agentResources(input: { engine?: EngineId }): AgentSessionResources;

  setDelegation(input: { delegation: Delegation }): void;
  setAutoDelegate(input: { enabled: boolean }): void;
  setRoutingLearning(input: { learningMode: LearningMode }): void;
  setAutoEscalate(input: { enabled: boolean }): void;
  worktreeUsage(): { count: number; bytes: number };
  cleanWorktrees(): { count: number; bytes: number };
  setReviewDeliveries(input: { enabled: boolean }): void;
  agentUpdate(input?: { engine?: EngineId }): void;
  appUpdate(input: { version: string }): void;
  reviewStart(input: { taskId: string } | { rootId: string }): void;
  decideReviewFinding(input: { id: string; finding: string; action: "fix" | "invalidate" }): void;
  setLimits(input: Partial<Limits>): void;
  setExecutionSettings(input: ExecutionUpdate): void;
  executionPanelVisibility(input: { open: boolean }): void;
  machineOptions(): { aliases: string[] };
  connectMachine(
    input: MachineConnection | VirtualEnvironmentRequest,
  ): MachineReport;
  importMachine(input: { name?: string }): MachineReport;
  runSshTask(input: {
    projectId: string;
    conversationId: string;
    target: string;
    directory: string;
    prompt: string;
  }): void;
  checkMachine(input: { id: string; prepareRuntime?: boolean }): MachineReport;
  archiveMachine(input: { id: string }): MachineReport;
  inspectMachineAgents(input: { id: string }): MachineAgentsReport;
  installMachineAgents(input: { id: string; engines: string[]; installsRtk?: boolean }): MachineAgentsReport;
  prepareMachineAgents(input: { id: string }): MachineAgentsReport;
  loginMachineAgent(input: { id: string; engine: string }): MachineAgentsReport;
  inspectLocalExecutor(input?: {
    engine?: string;
    target?: string;
    localSetup?: boolean;
  }): LocalExecutorReport;
  backUpInvalidExecutor(input: { context: EnvironmentContext }): LocalExecutorReport;
  installLocalPodman(input: { context: EnvironmentContext }): LocalExecutorReport;
  installEnvironment(input: EnvironmentSetupRequest): LocalExecutorReport;
  loginEnvironment(input: EnvironmentLoginRequest): LocalExecutorReport;
  prepareLocalExecutor(input: AutomaticExecutorRequest): LocalExecutorReport;
  prepareCodexImage(input?: {
    engine: string;
    target?: string;
    localSetup?: boolean;
  }): void;
  saveLocalExecutor(input: ExecutorSetupRequest): LocalExecutorReport;
  setAvailability(input: { scope: "space" | "workspace" | "session"; availability?: Availability }): void;
  agentLiveFrame(input: FrameRequest): BrowserFrame;
  agentLiveControl(input: ControlRequest): void;
  agentLiveInput(input: InputRequest): void;
  nativeAgentDetail(input: NativeAgentAddress): { messages: Message[]; canMessage: boolean };
  nativeAgentMessage(input: NativeAgentAddress & { text: string }): void;
  taskDetail(input: { id: string }): TaskDetail;
  taskRecover(input: { id: string }): void;
  taskStop(input: { id: string }): void;
  taskMessage(input: { id: string; text: string }): void;
  taskCompare(input: {
    prompt: string;
    choices: { engine: EngineId; model?: string; effort?: string }[];
  }): { group: string; taskIds: string[] };
  chooseComparisonTask(input: { id: string }): ChangeSet;

  pluginConnect(input: { id: EngineId }): void;
  pluginDisconnect(input: { id: EngineId }): void;
  saveAgentAccount(input: { engine: EngineId; tag: string; create?: boolean }): TerminalInfo | null;
  removeAgentAccount(input: { engine: EngineId }): void;
  pluginsRefresh(): void;
  agentRegistryList(input?: { query?: string }): RegistryCatalogue;
  agentRegistryInstall(input: { id: string }): RegistryAgentListing;
  agentRegistryCancel(input: { id: string }): void;
  agentRegistryRemove(input: { id: string }): void;
  login(input: { engine: EngineId }): TerminalInfo;
  loginDismiss(input: { engine: EngineId }): void;
  usageRefresh(): void;
  rtkStatus(): RtkStatus;
  rtkConfigure(input: { engine: EngineId }): TerminalInfo;

  plugin(input: { id: string; name: string; input?: unknown }): unknown;
  featureEnable(input: { id: string; enabled: boolean }): void;

  extensionRepository(input: { source: string; includeSkills: boolean; retry?: boolean }): ExtensionRepository;
  extensionReadme(input: { source: string }): RepositoryDocument;
  extensionInstall(input: { id: ExtensionId }): ExtensionInstallResult;
  extensionCancelInstall(input: { id: ExtensionId }): void;
  extensionUninstall(input: { id: ExtensionId; purge?: boolean }): void;
  extensionEnable(input: { id: ExtensionId; enabled: boolean }): void;
  setTheme(input: { id: ThemeId | null; scope?: ThemeScope }): void;

  modelProfiles(input: { engine: EngineId }): ProfiledModel[];
  modelProfileApprove(input: { family: string }): void;
  modelProfileReject(input: { family: string }): void;

  pendingSessions(): SessionSummary[];
  sessions(): SessionSummary[];
  searchSessions(input: { query: string; offset?: number }): {
    results: { id: string; title: string; snippet?: string; at: string }[];
    total: number;
  };
  sessionOpen(input: { id: string }): void;
  insightsLoad(input: { id: string }): SavedInsights | undefined;
  insightsAnalyze(input: { id: string }): SavedInsights;
  insightsRead(input: { id: string }): SavedInsights;
  sessionNew(input?: { path?: string } | null): void;
  sessionDerive(input: { conversationId: string; messageId: number; draft?: Snapshot["draft"] }): { id: string };
  sessionDuplicate(input: { id: string }): { id: string };
  sessionRename(input: { id: string; title: string }): void;
  sessionFolders(): { id: string; name: string }[];
  sessionFolderCreate(input: { name: string }): { id: string };
  sessionFolderRename(input: { id: string; name: string }): void;
  sessionFolderDelete(input: { id: string }): void;
  sessionMove(input: { id: string; folder: string | null }): void;
  setSessionStarred(input: { id: string; starred: boolean }): void;
  sessionArchive(input: { id: string; archived: boolean }): void;
  sessionSnooze(input: { id: string; snoozed: boolean; duration?: SnoozeDuration }): void;
  sessionMoveToProject(input: { id: string; path: string }): void;
  setSessionAutoArchiveDays(input: { days: number }): void;
  sessionDelete(input: { id: string }): void;
  githubSettings(input: { scopes: GitHubScope[] }): { accounts: string[]; problem?: GitHubAccountsProblem; choices: (GitHubChoice | null)[] };
  githubProfiles(input: { logins: string[] }): GitHubProfile[];
  githubLogin(): TerminalInfo;
  githubSave(input: { changes: { scope: GitHubScope; choice: GitHubChoice | null }[] }): void;
  spaceSave(input: Omit<ProjectSpace, "id"> & { id?: string }): string;
  spaceDelete(input: { id: string }): void;
  spaceReorder(input: { id: string; direction: "up" | "down" }): void;
  spaceSelect(input: { id: string; newWindow?: boolean }): void;
  projectMoveToSpace(input: { path: string; spaceId: string }): void;
  projectReorder(input: { workspaceId: string; targetWorkspaceId: string; spaceId: string }): void;
  workspaces(): string[];
  workspaceOpen(input: { path: string }): void;
  workspacePick(): boolean;
  rootSelect(input: { id: string }): void;
  projectSessions(input: { path: string }): SessionSummary[];
  projectArchive(input: { path: string; workspaceId?: string; archived: boolean }): void;
  projectRemove(input: { path: string; workspaceId?: string }): void;
  projectRelocate(input: { path: string }): { path: string } | null;
  projectFolders(input?: { path?: string }): ProjectFolder[];
  projectFolderAdd(input?: { path?: string }): boolean;
  projectFolderRemove(input: { path?: string; id: string }): void;

  voiceInstall(input?: { cancel?: boolean }): void;
  planWhiteboardDrawing(input: { request: string; scene: unknown[]; conversationId: string }): unknown[];
  readWhiteboardDrawing(input: { conversationId: string }): string | null;
  saveWhiteboardDrawing(input: { conversationId: string; drawing: string | null }): void;
  dictationStart(): void;
  dictationStop(): string | null;
  dictationCancel(): void;
  callStart(input?: { taskId?: string }): void;
  callEnd(): void;
  callInterrupt(): void;
  callMute(input: { muted: boolean }): void;
  setCallAgent(input: { engine?: EngineId; model?: string; effort?: string }): void;
  callModels(input: { engine: EngineId; refresh?: boolean }): ModelOption[];
  voiceSettings(input?: Partial<VoiceSettings>): VoiceSettings;
  voiceSample(input: { speaker?: number }): void;

  terminalOpen(input: { cols: number; rows: number; rootId?: string }): TerminalInfo;
  projectCommands(): ProjectCommands[];
  projectCommandRun(input: { rootId: string; id: string }): TerminalInfo;
  containers(): ContainerInventory;
  containerAction(input: { engine: ContainerEngine; id: string; action: "start" | "stop"; rootId?: string }): void;
  terminalAttach(input: { id: string }): string;
  terminalReveal(input: { id: string }): boolean;
  terminalWrite(input: { id: string; inputText: string }): void;
  terminalResize(input: { id: string; cols: number; rows: number }): void;
  terminalClose(input: { id: string }): void;

  browserStatus(): BrowserStatus;
  codegraphStatus(input?: { rootId?: string }): CodegraphStatus;
  codegraphInitialize(input: { rootId: string }): CodegraphStatus;
  codegraphCancelInitialize(input: { rootId: string }): CodegraphStatus;
  setLocale(input: { locale: Locale }): void;
  windowNew(input?: { path: string }): void;
  setUnsavedFileCount(input: { count: number }): void;
  setNotificationsEnabled(input: { enabled: boolean }): void;
  openExternal(input: { url: string }): void;

  mcpRegistryList(): {
    servers: Array<ManagedMcp & { signIn: McpSignIn; secretsInFile: string[] }>;
    access: Record<string, {
      workspace: string;
      eligible: string[];
      sessions: Array<{ agent: string; workspace: string; state: McpSessionState; label: string }>;
    }>;
    curated: CuratedMcp[];
    warnings?: McpWarning[];
  };
  mcpRegistrySave(input: ManagedMcpInput & { createOnly?: boolean }): ManagedMcp;
  mcpRegistryToggle(input: { name: string; enabled: boolean; projectPath?: string }): ManagedMcp;
  mcpRegistryTest(input: { name: string; projectPath?: string }): McpRegistryTestResult;
  mcpRegistryDiscover(): { servers: DiscoveredMcp[] };
  mcpRegistryRemove(input: { name: string }): void;
  mcpOAuthStart(input: { name: string }): { authorizationUrl: string };
  mcpOAuthSignOut(input: { name: string }): void;
  skillCatalogList(input: SkillCatalogQuery): SkillCatalogPage;
  skillPreview(input: SkillPreviewInput): SkillPreview;
  skillPackageInstall(input: { token: string }): ManagedSkill;
  skillRegistryList(): ManagedSkill[];
  skillRegistryToggle(input: { name: string; enabled: boolean; projectPath?: string }): ManagedSkill;
  skillRegistryRemove(input: { name: string }): void;
}

export interface Events {
  slashCommands: {
    group: Record<Locale, string>;
    commands: {
      name: string;
      description: Record<Locale, string>;
      argumentHint: Record<Locale, string>;
      opensMenu: boolean;
      showInPalette: boolean;
    }[];
  };
  snapshot: SnapshotDelta;
  transcript: TranscriptDelta;
  sessions: SessionsDelta;
  hostPressure: HostPressure | null;
  callTranscript: TranscriptDelta;
  modal: ModalView | null;
  mcpRegistryChanged: null;
  toast: { kind: "info" | "error"; text: string };
  terminalData: { id: string; outputText: string };
  microphoneLevel: number;
  callSpeech: { text: string; level: number; rowId: number | null; script: string };
  whiteboardRequest: { conversationId: string; request: string };
  callHearing: string;
  dictationPreview: string;
  dictationTextChunk: string;
  navigate: { view: "task"; id: string } | { view: "documents" };
  restoreDraft: { text: string; attachments: Attachment[] };
  closeRequested: null;
  panelShow: { conversationId: string; url?: string; path?: string; line?: number };
  plugin: { id: string; name: string; payload: unknown };
}

export type CommandName = keyof Commands;
export type CommandInput<K extends CommandName> = Parameters<Commands[K]>[0];
export type CommandResult<K extends CommandName> = ReturnType<Commands[K]>;

export type {
  AdapterCapabilities,
  AgentParticularity,
  AgentSessionResources,
  AgentSkillItem,
} from "../../../src/domain/agent-profile";
