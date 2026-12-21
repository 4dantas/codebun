import { machineWorkspace } from "./machine-workspace";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import type { Locale } from "../../../../src/i18n";
import { randomUUID } from "node:crypto";
import type { EditorSnapshot } from "../../../../src/ports/editor-access";
import { agentName } from "../../../../src/domain/agent-identity";
import { permittedEngines } from "../../../../src/application/availability";
import {
  type Conversation,
  type EngineAdapter,
  type EngineId,
  type Workspace,
} from "../../../../src/domain/types";
import { activeRoot } from "../../../../src/domain/workspace";
import { t } from "../../../../src/i18n/core";
import { ControlServer } from "../../../../src/adapters/mcp/control";
import { modelProfiles } from "../../../../src/application/model-profiles";
import { selectRoute, type RouteCandidate } from "../../../../src/domain/models/select";
import { AgentConnections } from "../../../../src/application/agent-connections";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import { type Modal } from "../../../../src/presentation/commands/commands";
import {
  BackgroundFullError,
  SessionOwnershipError,
  type BackgroundInput,
  type BackgroundResult,
} from "../../features/api/host";
import { FeatureServices } from "../../features/kernel/services";
import type { Commands } from "../../contracts/protocol";
import { Btw } from "./btw";
import { derivedT } from "./derived-conversation";
import type { HostOptions } from "../ports/host-ports";
import { working, type Parked } from "./session-activity";
import { Voice } from "../voice/voice";
import { WorkspaceFiles } from "../workspace/workspace-files";
import type { SessionOwnership } from "./session-ownership";
import {
  close,
  createParkedSession,
  maxBackground,
  prepareSession,
  reviewParkedSession,
} from "../composition/session-lifecycle";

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
    locale: Locale,
    copy?: boolean,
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

function requireUnheldSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  id: string,
): Session | undefined {
  const loadedSession =
    context.core.conversation.id === id
      ? context.core
      : context.parked.get(id)?.core;
  if (
    context.core.store.holder(id) ||
    context.ownership.heldElsewhere(id, loadedSession)
  )
    throw new SessionOwnershipError(t("store.sessionHeld"));
  return loadedSession;
}

function requireDispatchable(core: DesktopSession) {
  if (core.closing) throw new Error(t("core.sessionClosing"));
  if (core.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeRun"));
  if (
    core.switching ||
    (core.queuePaused && (core.queuedMessages.length > 0 || core.main.busy))
  )
    throw new Error(t("core.waitSwitch"));
  if (core.engineEnabled?.(core.conversation.engine) === false)
    throw new Error(
      t("plugins.notConnected", {
        name: agentManifest(core.conversation.engine).name,
      }),
    );
}

function dispatchPrompt(
  core: DesktopSession,
  input: BackgroundInput,
): BackgroundResult {
  input.signal?.throwIfAborted();
  requireDispatchable(core);
  const preparation = input.beforeDispatch?.(core.conversation.id);
  const instructions = preparation?.instructions ?? input.instructions;
  if (instructions !== undefined)
    core.store.setPreference(
      `conversation-instructions:${core.conversation.id}`,
      instructions,
    );
  const queuedBefore = new Set(
    core.queuedMessages.map((message) => message.id),
  );
  const submitted = core.submitMessage(input.prompt);
  const queued = core.queuedMessages.find(
    (message) => !queuedBefore.has(message.id),
  );
  const completion = waitForPromptCompletion(
    core,
    submitted,
    core.main.busy,
    queued?.id,
  );
  void completion.catch(() => {});
  return { id: core.conversation.id, completion };
}

async function waitForPromptCompletion(
  core: DesktopSession,
  submitted: Promise<boolean>,
  runningTurn: DesktopSession["main"]["busy"],
  queuedMessageId?: string,
) {
  const accepted = await submitted;
  await runningTurn;
  const operation = core.store.operation(`principal:${core.conversation.id}`);
  if (
    !accepted ||
    operation?.status === "settled-error" ||
    core.main.state === "unknown"
  )
    throw new Error(operation?.message || core.notice);
  if (
    core.queuePaused ||
    (queuedMessageId !== undefined &&
      core.queuedMessages.some((message) => message.id === queuedMessageId))
  )
    throw new Error(t("core.turnInterrupted"));
}

export function startBackground<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  input: BackgroundInput,
): Promise<BackgroundResult> {
  const { engine, mode, effort, ultracode } = context.core.conversation;
  const initial = {
    engine,
    mode: input.mode ?? mode,
    model: context.core.requestedModel(),
    effort,
    ultracode,
  };
  const startedRun = context.swapQueue.then(async () => {
    input.signal?.throwIfAborted();
    if (context.stopping) throw new Error(t("core.sessionClosing"));
    if (!input.prompt?.trim()) throw new Error(t("cmd.chooseEngine"));
    const workspace = await context.backgroundWorkspace(input);
    if (context.stopping) throw new Error(t("core.sessionClosing"));
    input.signal?.throwIfAborted();
    const loadedSession = input.sessionId
      ? requireUnheldSession(context, input.sessionId)
      : undefined;
    if (loadedSession) return dispatchPrompt(loadedSession, input);
    if (context.parked.size >= maxBackground)
      throw new BackgroundFullError(
        t("host.backgroundFull", { count: maxBackground }),
      );
    const store = context.openStore();
    const { core, control, plugins } = await prepareSession(
      context,
      store,
      workspace,
      input.sessionId,
      (plugins) => {
        const allowedAgents = permittedEngines(store, workspace.id, plugins.ids());
        if (
          !input.sessionId &&
          allowedAgents &&
          !allowedAgents.includes(initial.engine)
        )
          throw new Error(
            t("core.agentUnavailable", {
              name: agentManifest(initial.engine).name,
            }),
          );
        if (!input.sessionId && !plugins.connected(initial.engine))
          throw new Error(
            t("plugins.notConnected", { name: agentManifest(initial.engine).name }),
          );
        return input.sessionId ? undefined : initial;
      },
      input.title,
      !input.sessionId,
    );
    const parked = createParkedSession(context, {
      core,
      control,
      plugins,
      source: input.workspace,
      wasWaitingForPermission: false,
    });
    try {
      if (context.stopping) throw new Error(t("core.sessionClosing"));
      context.rememberState(core);
      context.parked.set(core.conversation.id, parked);
      core.on("change", parked.onSessionChange);
      const dispatched = dispatchPrompt(core, input);
      void dispatched.completion!.then(
        parked.onSessionChange,
        parked.onSessionChange,
      );
      reviewParkedSession(context, parked);
      context.schedule();
      return dispatched;
    } catch (error) {
      context.parked.delete(core.conversation.id);
      core.off("change", parked.onSessionChange);
      try {
        if (!input.sessionId && !core.main.busy && !core.main.session)
          store.deleteUndispatchedConversation(core.conversation.id);
      } finally {
        await close(context, core, control);
      }
      throw error;
    }
  });
  context.swapQueue = startedRun.then(
    () => {},
    () => {},
  );
  return startedRun;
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
      context.locale,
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
      context.locale,
      true,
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
