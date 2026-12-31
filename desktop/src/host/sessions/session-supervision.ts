import { machineWorkspace } from "./machine-workspace";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import type { Locale } from "../../../../src/i18n";
import type { EditorSnapshot } from "../../../../src/ports/editor-access";
import {
  type Conversation,
  type EngineAdapter,
  type EngineId,
  type Workspace,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { ControlServer } from "../../../../src/adapters/mcp/control";
import { AgentConnections } from "../../../../src/application/agent-connections";
import type { DesktopSession } from "../ports/session-port";
import { type Modal } from "../../../../src/presentation/commands/commands";
import { type BackgroundInput } from "../../features/api/host";
import { FeatureServices } from "../../features/kernel/services";
import type { Commands } from "../../contracts/protocol";
import { Btw } from "./btw";
import { derivedT } from "./derived-conversation";
import type { HostOptions } from "../ports/host-ports";
import { working, type Parked } from "./session-activity";
import { Voice } from "../voice/voice";
import { WorkspaceFiles } from "../workspace/workspace-files";
import type { SessionOwnership } from "./session-ownership";
import { maxBackground } from "../composition/session-lifecycle";
export { startBackground } from "./background-start";

export { maxBackground } from "../composition/session-lifecycle";
const maxSessionNameLength = 60;

export type InitialSessionSettings = Pick<
  Conversation,
  "engine" | "mode" | "model" | "effort" | "ultracode"
>;

export interface SessionSupervisionContext<Session extends DesktopSession> {
  readonly spaces: import("./project-spaces").WindowSpaces;
  backgroundWorkspace(
    input: Omit<BackgroundInput, "prompt">,
  ): Promise<Workspace>;
  loadWorkspace(
    path: string,
    options?: { allowUnavailable?: boolean; focus?: string },
  ): Promise<Workspace>;
  core: Session;
  readonly parked: Map<string, Parked<Session>>;
  readonly ownership: SessionOwnership;
  readonly shutdowns: Map<Session, Promise<void>>;
  guarded(operation: string, work: () => unknown): void;
  stopping: boolean;
  plugins: AgentConnections;
  swapQueue: Promise<unknown>;
  swap(
    path: string,
    resume: "last" | "new" | (string & {}),
    focus?: string,
  ): Promise<void>;
  openStore: () => Session["store"];
  beforeReopening(store: Session["store"], id: string): void;
  deriveConversation(
    store: Session["store"],
    source: Conversation,
    input: Parameters<Commands["sessionDerive"]>[0],
    options: { locale: Locale; shouldDuplicate?: boolean },
  ): Conversation;
  makeAgentConnections: (store: Session["store"]) => AgentConnections;
  makeCoordinator: (
    store: Session["store"],
    workspace: Workspace,
    adapters: Record<EngineId, EngineAdapter>,
    id?: string,
    initial?: InitialSessionSettings,
  ) => Session;
  makeControl: (core: Session) => ControlServer;
  rememberState: (core: Session) => void;
  readonly schedule: () => void;
  readonly closingCores: WeakSet<Session>;
  readonly workingSince: Map<string, string>;
  swapsInProgress: number;
  readonly voice: Voice;
  readonly btw: Btw;
  readonly onSessionChange: () => void;
  control: ControlServer;
  currentWorkspaceSource: () => string;
  recordFinished: (id: string, unseen: boolean) => void;
  checkNotifications: (core?: Session) => void;
  toast: (kind: "info" | "error", text: string) => void;
  unsavedFileCount: number;
  readonly editorSnapshot?: EditorSnapshot;
  readonly options: HostOptions;
  readonly locale: Locale;
  isWelcomeScreen: boolean;
  readonly features: FeatureServices;
  markSeen: (id: string) => void;
  refreshModels: (
    core: Session,
    engine: EngineId,
    force?: boolean,
  ) => Promise<boolean>;
  shouldResetTranscript: boolean;
  readonly workspaceFiles: WorkspaceFiles;
  showModal: (modal: Modal | null) => void;
  readonly isInstallationStateRequested: boolean;
  refreshAgentConnections: () => Promise<void>;
  readonly isPageListening: boolean;
  push: () => void;
}

export async function backgroundWorkspace<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  input: Omit<BackgroundInput, "prompt">,
): Promise<Workspace> {
  const workspace = await context.loadWorkspace(input.workspace);
  const savedConversation = input.sessionId
    ? context.core.store.conversation(input.sessionId)
    : undefined;
  if (input.sessionId && !savedConversation)
    throw new Error(t("core.conversationNotFound"));
  if (savedConversation && savedConversation.workspace.id !== workspace.id)
    throw new Error(t("core.conversationOtherWorkspace"));
  if (workspace.id === MACHINE_WORKSPACE_ID && savedConversation)
    return machineWorkspace(context.options.statePath, savedConversation.workspace.activeRootId);
  const rootId = savedConversation
    ? savedConversation.workspace.activeRootId
    : input.rootId;
  if (rootId) {
    if (!workspace.folders.some((root) => root.id === rootId && root.available))
      throw new Error(t("core.folderUnavailable"));
    workspace.activeRootId = rootId;
  }
  return workspace;
}

export function closeRequest<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
): boolean {
  if (!context.unsavedFileCount) return true;
  context.options.emit("closeRequested", null);
  return false;
}

export function open<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  path: string,
  resume: "last" | "new" | (string & {}),
  focus?: string,
): Promise<void> {
  return enqueueSwap(context, () => context.swap(path, resume, focus));
}

function enqueueSwap<Session extends DesktopSession, Result>(
  context: SessionSupervisionContext<Session>,
  work: () => Promise<Result>,
): Promise<Result> {
  const startedRun = context.swapQueue.then(work);
  context.swapQueue = startedRun.catch(() => {});
  return startedRun;
}

function requireRoomForDerivedSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
) {
  if (working(context.core) && context.parked.size >= maxBackground)
    throw new Error(t("host.backgroundFull", { count: maxBackground }));
}

async function switchToDerivedConversation<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  source: string,
  conversation: Conversation,
) {
  await context.swap(source, conversation.id);
  context.spaces.remember(context.core);
  context.isWelcomeScreen = false;
  if (context.isPageListening) context.push();
  context.schedule();
  return { id: conversation.id };
}

export function deriveSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  input: Parameters<Commands["sessionDerive"]>[0],
): Promise<{ id: string }> {
  return enqueueSwap(context, async () => {
    if (context.stopping || context.core.closing)
      throw new Error(t("core.sessionClosing"));
    if (context.core.conversation.id !== input.conversationId)
      throw new Error(derivedT(context.locale, "stale"));
    if (context.core.switching) throw new Error(t("core.waitSwitch"));
    requireRoomForDerivedSession(context);
    const source = context.currentWorkspaceSource();
    const conversation = context.deriveConversation(
      context.core.store,
      context.core.conversation,
      input,
      { locale: context.locale },
    );
    return switchToDerivedConversation(context, source, conversation);
  });
}

export function duplicateSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  id: string,
): Promise<{ id: string }> {
  return enqueueSwap(context, async () => {
    if (context.stopping || context.core.closing)
      throw new Error(t("core.sessionClosing"));
    if (context.core.switching) throw new Error(t("core.waitSwitch"));
    requireRoomForDerivedSession(context);
    const { store, conversation: openConversation } = context.core;
    const original =
      id === openConversation.id ? openConversation : store.conversation(id);
    if (!original || original.workspace.id !== openConversation.workspace.id)
      throw new Error(derivedT(context.locale, "noSession"));
    const source = context.currentWorkspaceSource();
    const copy = context.deriveConversation(
      store,
      original,
      { conversationId: id, messageId: 0 },
      { locale: context.locale, shouldDuplicate: true },
    );
    return switchToDerivedConversation(context, source, copy);
  });
}

export function validateSessionName<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  requestedName: string,
): string {
  const name = typeof requestedName === "string" ? requestedName.trim() : "";
  if (!name || name.length > maxSessionNameLength)
    throw new Error(derivedT(context.locale, "invalidName"));
  return name;
}

export function requireSessionFolderId<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  id: string,
): string {
  const { store, conversation } = context.core;
  if (
    !store.folders(conversation.workspace.id).some((folder) => folder.id === id)
  )
    throw new Error(derivedT(context.locale, "noFolder"));
  return id;
}
