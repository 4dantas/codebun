import type { Locale } from "../../../../src/i18n";
import type { RtkStatus } from "../../../../src/domain/rtk";
import type { HostManagedTools } from "../composition/managed-tools";
import type { EditorSnapshot } from "../../../../src/ports/editor-access";
import type {
  EngineId,
  ModelOption,
  QueuedMessage,
  RootFolder,
} from "../../../../src/domain/types";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import type { RegistryAgents } from "../../../../src/adapters/engines/registry/registry-agents";
import type { AppUpdate } from "../../../../src/domain/updates";
import type { DesktopSession } from "./session-port";
import type { Modal } from "../../../../src/presentation/commands/commands";
import type { FeatureServices } from "../../features/kernel/services";
import type {
  CommandInput,
  Commands,
  SessionSummary,
  SessionsDelta,
  Snapshot,
  TerminalInfo,
  TranscriptDelta,
} from "../../contracts/protocol";
import type { ThemeSnapshot } from "../../contracts/themes";
import type { Btw } from "../sessions/btw";
import type { Containers } from "../workspace/containers";
import type { Handlers, HostOptions, TerminalPort } from "./host-ports";
import type { Maintenance } from "../services/maintenance";
import type { RemoteConnection } from "../services/remote";
import type { Parked } from "../sessions/session-activity";
import type { Voice } from "../voice/voice";
import type { WorkspaceFiles } from "../workspace/workspace-files";

export type LocalCommands = Pick<
  Handlers,
  | "insightsLoad"
  | "stopHeaviestAgent"
  | "insightsAnalyze"
  | "insightsRead"
  | "searchSessions"
  | "modelProfiles"
  | "modelProfileApprove"
  | "modelProfileReject"
  | "memoryList"
  | "memorySave"
  | "memoryForget"
  | "memoryDaily"
  | "memoryUndo"
>;

export interface HostCommandsContext<Session extends DesktopSession> {
  readonly spaces: import("../sessions/project-spaces").WindowSpaces;
  readonly localCommands: LocalCommands;
  readonly handlers: Handlers;
  readonly plugins: AgentConnections;
  readonly features: FeatureServices;
  readonly themeSnapshot: () => ThemeSnapshot;
  readonly core: Session;
  readonly isWelcomeScreen: boolean;
  readonly schedule: () => void;
  readonly managedTools: HostManagedTools;
  readonly registryAgents: RegistryAgents;
  readonly terminals: TerminalPort;
  readonly options: HostOptions;
  readonly refreshAgentConnections: () => Promise<void>;
  readonly remote: RemoteConnection;
  readonly maintenance: Maintenance;
  readonly swapQueue: Promise<unknown>;
  isPageListening: boolean;
  readonly markSeen: (id: string) => void;
  shouldResetTranscript: boolean;
  unsavedFileCount: number;
  setEditorSnapshot(snapshot: EditorSnapshot): void;
  hasAskedForUpdates: boolean;
  readonly checkUpdates: (announce?: boolean) => Promise<void>;
  readonly appUpdate: AppUpdate | undefined;
  readonly voice: Voice;
  readonly btw: Btw;
  readonly snapshot: () => Snapshot;
  readonly primeSnapshot: (snapshot: Snapshot) => void;
  readonly transcript: () => TranscriptDelta;
  readonly loadEarlierMessages: () => void;
  readonly sessionsDelta: (reset: boolean) => SessionsDelta | undefined;
  readonly runCommand: (work: () => unknown) => void;
  readonly slash: (line: string) => Promise<void>;
  readonly submitUserMessage: (
    text: string,
    editable?: Pick<QueuedMessage, "draft" | "attachments">,
  ) => Promise<boolean>;
  readonly pendingSettings:
    { core: Session; settings: CommandInput<"configure"> } | undefined;
  readonly toast: (kind: "info" | "error", text: string) => void;
  readonly pendingModalChoice:
    { id: string; run: NonNullable<Modal["choose"]> } | undefined;
  readonly configure: (core: Session, input: CommandInput<"configure">) => void;
  readonly refreshModels: (
    core: Session,
    engine: EngineId,
    force?: boolean,
  ) => Promise<boolean>;
  readonly pickerModels: (
    core: Session,
    engine: EngineId,
    models?: ModelOption[],
  ) => ModelOption[];
  readonly liveSessions: () => Iterable<DesktopSession>;
  readonly parked: Map<string, Parked<Session>>;
  isUpdatingAgents: boolean;
  readonly connectedEngines: () => EngineId[];
  guarded(operation: string, work: () => unknown): void;
  readonly engineBusy: (engine: EngineId) => boolean;
  readonly startPeriodicUpdateCheck: () => void;
  readonly isInstallationStateRequested: boolean;
  readonly login: (engine: EngineId) => Promise<TerminalInfo>;
  readonly isLoggingIn: (engine: EngineId) => boolean;
  readonly project: (id?: string) => RootFolder;
  locale: Locale;
  setLocale(locale: Locale): void;
  readonly activeRootPath: () => string;
  readonly refreshRtk: () => Promise<RtkStatus>;
  readonly workspaceFiles: WorkspaceFiles;
  readonly sessionList: (workspaceId?: string) => SessionSummary[];
  readonly openWorkspace: (
    path: string,
    resume: "last" | "new" | (string & {}),
    target?: import("../windows/host-window").WorkspaceTarget,
  ) => Promise<void>;
  readonly currentWorkspaceSource: () => string;
  readonly deriveSession: (
    input: Parameters<Commands["sessionDerive"]>[0],
  ) => Promise<{ id: string }>;
  readonly duplicateSession: (id: string) => Promise<{ id: string }>;
  readonly validSessionName: (value: string) => string;
  readonly existingFolderId: (id: string) => string;
  readonly recentWorkspaces: () => string[];
  readonly containers: Containers;
}
