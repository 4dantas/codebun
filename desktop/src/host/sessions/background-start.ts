import type { AgentConnections } from "../../../../src/application/agent-connections";
import type { Workspace } from "../../../../src/domain/types";
import type { InitialSessionSettings } from "./session-supervision";
import { permittedEngines } from "../../../../src/application/availability";
import { t } from "../../../../src/i18n/core";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import {
  BackgroundFullError,
  SessionOwnershipError,
  type BackgroundInput,
  type BackgroundResult,
} from "../../features/api/host";
import {
  close,
  createParkedSession,
  maxBackground,
  prepareSession,
  reviewParkedSession,
} from "../composition/session-lifecycle";
import { type SessionSupervisionContext } from "./session-supervision";

export function requireUnheldSession<Session extends DesktopSession>(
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

export function requireDispatchable(core: DesktopSession) {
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

export function dispatchPrompt(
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

export async function waitForPromptCompletion(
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

interface BackgroundStart<Session extends DesktopSession> {
  input: BackgroundInput;
  initial: InitialSessionSettings;
  workspace: Workspace;
  store: Session["store"];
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
  const startedRun = context.swapQueue.then(() => runBackground(context, input, initial));
  context.swapQueue = startedRun.then(
    () => {},
    () => {},
  );
  return startedRun;
}

async function runBackground<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  input: BackgroundInput,
  initial: InitialSessionSettings,
) {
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
  return openInBackground(context, { input, initial, workspace, store: context.openStore() });
}

function configureBackground<Session extends DesktopSession>(
  { input, initial, workspace, store }: BackgroundStart<Session>,
  plugins: AgentConnections,
) {
  const allowedAgents = permittedEngines(store, workspace.id, plugins.ids());
  if (input.sessionId) return undefined;
  if (allowedAgents && !allowedAgents.includes(initial.engine))
    throw new Error(
      t("core.agentUnavailable", {
        name: agentManifest(initial.engine).name,
      }),
    );
  if (!plugins.connected(initial.engine))
    throw new Error(
      t("plugins.notConnected", { name: agentManifest(initial.engine).name }),
    );
  return initial;
}

async function openInBackground<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  start: BackgroundStart<Session>,
) {
  const { input, workspace, store } = start;
  const { core, control, plugins } = await prepareSession(context, {
    store,
    workspace,
    sessionId: input.sessionId,
    title: input.title,
    discardNewOnFailure: !input.sessionId,
    configure: (plugins) => configureBackground(start, plugins),
  });
  const parked = createParkedSession(context, {
    core,
    control,
    plugins,
    source: input.workspace,
    wasWaitingForPermission: false,
  });
  try {
    return parkAndDispatch(context, parked, input);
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
}

function parkAndDispatch<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  parked: ReturnType<typeof createParkedSession<Session>>,
  input: BackgroundInput,
) {
  const { core } = parked;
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
}
