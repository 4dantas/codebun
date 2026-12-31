import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { permittedEngines } from "../../../../src/application/availability";
import type { Preferences } from "../../../../src/ports/persistence";
import {
  errorMessage,
  type EngineId,
  type Workspace,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import { projectSpace, readSpaces } from "./project-spaces";
import { working, type Parked } from "./session-activity";
import {
  close,
  leaveCurrentSession,
  maxBackground,
  prepareSession,
  resumeParked,
} from "../composition/session-lifecycle";
import type { DesktopSession } from "../ports/session-port";
import type { SessionSupervisionContext } from "./session-supervision";

function startableEngines(
  store: Preferences,
  workspaceId: string,
  connected: EngineId[],
) {
  return permittedEngines(store, workspaceId, connected);
}

export class WorkspaceOpenError extends Error {}

export async function swap<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  path: string,
  resume: "last" | "new" | (string & {}),
  focus?: string,
): Promise<void> {
  if (context.stopping) throw new Error(t("core.sessionClosing"));
  const workspace = await context
    .loadWorkspace(path, {
      allowUnavailable: true,
      focus,
    })
    .catch((error) => {
      throw new WorkspaceOpenError(errorMessage(error), { cause: error });
    });
  if (context.stopping) throw new Error(t("core.sessionClosing"));
  if (isAlreadyActive(context, workspace.id, resume)) return;
  const parkedSession = findParkedSession(context, workspace.id, resume);
  requireRoomToParkCurrent(context, parkedSession);
  return activateDestination(context, workspace, resume, parkedSession);
}

function isAlreadyActive<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  workspaceId: string,
  resume: string,
) {
  const isSpecificSession = resume !== "last" && resume !== "new";
  if (isSpecificSession) return context.core?.conversation.id === resume;
  return (
    resume === "last" &&
    context.core?.conversation.workspace.id === workspaceId &&
    working(context.core)
  );
}

function requireRoomToParkCurrent<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  parkedSession: Parked<Session> | undefined,
) {
  if (
    !parkedSession &&
    context.core &&
    working(context.core) &&
    context.parked.size >= maxBackground
  )
    throw new Error(t("host.backgroundFull", { count: maxBackground }));
}

async function activateDestination<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  workspace: Workspace,
  resume: string,
  parkedSession: Parked<Session> | undefined,
) {
  context.swapsInProgress++;
  let prepared: Awaited<ReturnType<typeof prepareSession<Session>>> | undefined;
  try {
    if (!parkedSession) {
      const destination = prepareDestinationSession(context, workspace, resume);
      if (!destination) return;
      prepared = await destination;
    }
    if (context.core) await context.features.reset();
    if (context.stopping) throw new Error(t("core.sessionClosing"));
    if (context.core) await leaveCurrentSession(context);
    if (context.stopping) throw new Error(t("core.sessionClosing"));
    if (parkedSession) resumeParked(context, parkedSession);
    else {
      context.core = prepared!.core;
      context.control = prepared!.control;
      context.plugins = prepared!.plugins;
      prepared = undefined;
      context.rememberState(context.core);
      context.core.on("change", context.onSessionChange);
    }
    refreshActiveSession(context);
  } finally {
    context.swapsInProgress--;
    if (prepared) await close(context, prepared.core, prepared.control);
  }
}

function refreshActiveSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
) {
  context.markSeen(context.core.conversation.id);
  context.guarded("refresh models", () =>
    context.refreshModels(context.core, context.core.conversation.engine),
  );
  context.shouldResetTranscript = true;
  context.workspaceFiles.invalidate();
  context.showModal(null);
  if (context.isInstallationStateRequested)
    context.guarded("refresh plugins", context.refreshAgentConnections);
}

function prepareDestinationSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  workspace: Workspace,
  resume: "last" | "new" | (string & {}),
) {
  const store = context.openStore();
  let sessionId = resume === "new" ? undefined : resume;
  try {
    if (resume === "last")
      sessionId = findResumableConversationId(context, store, workspace.id);
  } catch (error) {
    store.close();
    throw error;
  }
  if (sessionId && sessionId === context.core?.conversation.id) {
    store.close();
    return undefined;
  }
  return prepareSession(context, {
    store,
    workspace,
    sessionId,
    configure: (plugins) =>
      applyWorkspaceDefaults(context, { store, workspace, sessionId }, plugins),
  });
}

function findParkedSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  workspaceId: string,
  resume: "last" | "new" | (string & {}),
) {
  if (resume === "new") return undefined;
  if (resume !== "last") return context.parked.get(resume);
  return [...context.parked.values()].findLast(
    (candidate) => candidate.core.conversation.workspace.id === workspaceId,
  );
}

function findResumableConversationId<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  store: Session["store"],
  workspaceId: string,
) {
  const conversations = store.conversations(workspaceId);
  const canOpen = (sessionId: string) =>
    !store.holder(sessionId) && !context.ownership.heldElsewhere(sessionId, context.core);
  const spaceId = workspaceId === MACHINE_WORKSPACE_ID ? workspaceId : projectSpace(readSpaces(store), workspaceId);
  const remembered = context.spaces.lastSession(store, spaceId);
  if (remembered && conversations.some((conversation) => conversation.id === remembered) &&
      !store.isSessionArchived(remembered) && canOpen(remembered)) return remembered;
  return conversations.find((conversation) =>
    (workspaceId !== MACHINE_WORKSPACE_ID || !store.isSessionArchived(conversation.id)) &&
    canOpen(conversation.id))?.id;
}

function applyWorkspaceDefaults<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  { store, workspace, sessionId: id }: { store: Session["store"]; workspace: Workspace; sessionId: string | undefined },
  plugins: AgentConnections,
) {
  const connected = startableEngines(
    store,
    workspace.id,
    plugins.ids().filter(plugins.connected),
  );
  const preferred = store.preference("engine") as EngineId | null;
  if (!id && connected.length && !connected.includes(preferred!))
    store.setPreference("engine", connected[0]!);
  if (!id) return undefined;
  const savedConversation = store.conversation(id);
  if (!savedConversation) throw new Error(t("core.conversationNotFound"));
  if (savedConversation.workspace.id !== workspace.id)
    throw new Error(t("core.conversationOtherWorkspace"));
  context.beforeReopening(store, id);
  const rootId = savedConversation.workspace.activeRootId;
  if (workspace.folders.some((root) => root.id === rootId))
    workspace.activeRootId = rootId;
  return undefined;
}
