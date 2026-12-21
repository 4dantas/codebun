import type { patchStats } from "../../../../src/application/best-of-n";
import type { EditorSnapshot } from "../../../../src/ports/editor-access";
import type { StoredSession } from "../../../../src/ports/persistence";
import type { ChangeSet } from "../../../../src/domain/types";
import type { AgentUpdate, AppUpdate } from "../../../../src/domain/updates";
import type { Locale } from "../../../../src/i18n";
import type { ControlServer } from "../../../../src/adapters/mcp/control";
import type { AgentConnectionStatus } from "../../../../src/domain/agent-connections";
import type { LocalCoordinator as Coordinator } from "../../../../src/composition/local-coordinator";
import type { Store } from "../../../../src/adapters/storage/store";
import type { Modal } from "../../../../src/presentation/commands/commands";
import type { CommandInput, Snapshot } from "../../contracts/protocol";
import type { Btw } from "../sessions/btw";
import type { WatchState } from "../windows/focus-notifications";
import type { TerminalPort } from "../ports/host-ports";
import type { Maintenance } from "../services/maintenance";
import type { RemoteConnection } from "../services/remote";
import type { SessionOwnership } from "../sessions/session-ownership";
import type { SentCollections, TranscriptRead } from "../sessions/session-projection";
import type { Voice } from "../voice/voice";
import type { WorkspaceFiles } from "../workspace/workspace-files";
import type { Containers } from "../workspace/containers";

import { WindowSpaces } from "../sessions/project-spaces";

export class HostContextState {
  readonly spaces = new WindowSpaces();
  ownership!: SessionOwnership;
  shutdowns = new Map<Coordinator, Promise<void>>();
  control!: ControlServer;
  terminals!: TerminalPort;
  containers!: Containers;
  remote!: RemoteConnection;
  voice!: Voice;
  btw!: Btw;
  probes: AgentConnectionStatus[] = [];
  locale: Locale = "pt";
  shouldResetTranscript = true;
  lastTranscriptRead?: TranscriptRead<Coordinator>;
  sentKeys = new Map<keyof Snapshot, unknown>();
  sentCollections: SentCollections = {};
  sentNativeAgents?: Snapshot["nativeAgents"];
  sentSessionRows = new Map<string, string>();
  sentSessionOrder = "";
  sentSessionsFingerprint = "";
  storedSessions?: {
    key: string;
    store: Store;
    rows: StoredSession[];
    holders: number[];
  };
  polledForeignRevision = 0;
  patchSummaries = new WeakMap<
    ChangeSet,
    { patch: string; stats: ReturnType<typeof patchStats> }
  >();
  isPageListening = false;
  swapsInProgress = 0;
  swapQueue: Promise<unknown> = Promise.resolve();
  probeRun = 0;
  isInstallationStateRequested = false;
  agentUpdates: AgentUpdate[] = [];
  appUpdate: AppUpdate | undefined;
  hasAskedForUpdates = false;
  isUpdatingAgents = false;
  rtkRun = 0;
  pendingModalChoice?: {
    id: string;
    run: NonNullable<Modal["choose"]>;
  };
  unsavedFileCount = 0;
  editorSnapshot?: EditorSnapshot;
  pendingSettings?: {
    core: Coordinator;
    settings: CommandInput<"configure">;
  };
  isWindowFocused = true;
  notificationWatches = new WeakMap<Coordinator, WatchState>();
  workingSince = new Map<string, string>();
  finishedConversations = new Map<
    string,
    { finishedAt: string; unseen: boolean }
  >();
  closingCores = new WeakSet<Coordinator>();
  isStopping = false;
  maintenance!: Maintenance;
  workspaceFiles!: WorkspaceFiles;
}
