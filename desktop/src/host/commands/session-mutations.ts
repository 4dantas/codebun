import { removeSessionGitArtifacts, sessionGitArtifacts } from "../../../../src/adapters/workspace/session-artifacts";
import { settledStates, type Conversation } from "../../../../src/domain/types";
import { derivedT } from "../sessions/derived-conversation";
import { working } from "../sessions/session-activity";
import {
  isSessionAutoArchiveDays,
  isSnoozeDuration,
  sessionAutoArchiveDaysKey,
  sessionWakeAt,
} from "../sessions/session-maintenance";
import { loadProject } from "../sessions/host-projects";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { DesktopSession } from "../ports/session-port";

export function sessionMutationCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    sessionRename: ({ id, title }) => renameSession(context, id, title),
    sessionMove: ({ id, folder }) =>
      writeSessionChanges(context, id, (store, conversation) => {
        if (
          folder !== null &&
          !store.folders(conversation.workspace.id).some((group) => group.id === folder)
        )
          throw new Error(derivedT(context.locale, "noFolder"));
        store.moveSession(id, folder);
      }),
    sessionMoveToProject: ({ id, path }) => moveSessionToProject(context, id, path),
    setSessionStarred: ({ id, starred }) =>
      writeSessionChanges(context, id, (store) => store.setSessionStar(id, starred === true)),
    sessionArchive: ({ id, archived }) =>
      writeSessionChanges(context, id, (store) => store.setSessionArchived(id, archived === true)),
    sessionSnooze: ({ id, snoozed, duration }) => {
      const shouldSnooze = snoozed === true;
      if (duration !== undefined && !isSnoozeDuration(duration))
        throw new Error(derivedT(context.locale, "invalidSnoozeDuration"));
      const wakeAt = shouldSnooze ? sessionWakeAt(duration) : undefined;
      writeSessionChanges(context, id, (store) => store.setSessionSnoozed(id, shouldSnooze, wakeAt));
    },
    sessionDelete: ({ id }) => deleteSession(context, id),
    setSessionAutoArchiveDays: ({ days }) => {
      if (!isSessionAutoArchiveDays(days))
        throw new Error(derivedT(context.locale, "invalidAutoArchiveDays"));
      const { store } = context.core;
      if (store.preference(sessionAutoArchiveDaysKey) === String(days)) return;
      store.setPreference(sessionAutoArchiveDaysKey, String(days));
      context.schedule();
    },
  } satisfies Partial<Handlers>;
}

function writeSessionChanges<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
  update: (store: Session["store"], conversation: Conversation) => void,
) {
  const { store } = context.core;
  store.writeSessionChanges(() => update(store, requireSession(context, sessionId)));
  context.schedule();
}

function requireSession<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  const conversation = context.core.store.conversation(sessionId);
  if (!conversation) throw new Error(derivedT(context.locale, "sessionNotFound"));
  return conversation;
}

function findLiveSession<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  if (context.core.conversation.id === sessionId) return context.core;
  const parkedCore = context.parked.get(sessionId)?.core;
  if (parkedCore) return parkedCore;
  for (const session of context.liveSessions())
    if (session.conversation.id === sessionId) return session;
}

function renameSession<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
  title: string,
) {
  const validTitle = context.validSessionName(title);
  const liveConversation = findLiveSession(context, sessionId)?.conversation;
  writeSessionChanges(context, sessionId, (store, savedConversation) => {
    if (store.holder(sessionId)) throw new Error(derivedT(context.locale, "renameHeld"));
    store.saveConversation({ ...(liveConversation ?? savedConversation), title: validTitle });
  });
  if (liveConversation) liveConversation.title = validTitle;
}

function isSessionBusy<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  const liveSession = findLiveSession(context, sessionId);
  return !!context.core.store.holder(sessionId) ||
    (liveSession !== undefined && (liveSession !== context.core || working(liveSession)));
}

async function leaveSessionForMutation<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  if (context.core.conversation.id === sessionId)
    await context.openWorkspace(context.currentWorkspaceSource(), "new");
}

async function deleteSession<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  requireSession(context, sessionId);
  if (isSessionBusy(context, sessionId))
    throw new Error(derivedT(context.locale, "deleteBusy"));
  await leaveSessionForMutation(context, sessionId);
  const artifacts = sessionGitArtifacts(context.core.store, sessionId);
  writeSessionChanges(context, sessionId, (store) => {
    if (findLiveSession(context, sessionId) || store.holder(sessionId))
      throw new Error(derivedT(context.locale, "deleteBusy"));
    store.deleteConversation(sessionId);
  });
  await removeSessionGitArtifacts(artifacts);
}

function requireMovableSession<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  const { store } = context.core;
  if (
    isSessionBusy(context, sessionId) ||
    store.pendingPermissions(sessionId).length ||
    store.tasks(sessionId).some((task) => !settledStates.includes(task.state))
  )
    throw new Error(derivedT(context.locale, "moveBusy"));
}

async function moveSessionToProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
  path: string,
) {
  requireSession(context, sessionId);
  const workspace = await loadProject(context, path);
  if (requireSession(context, sessionId).workspace.id === workspace.id) return;
  requireMovableSession(context, sessionId);
  await leaveSessionForMutation(context, sessionId);

  const { store } = context.core;
  const didMove = store.writeSessionChanges(() => {
    const conversation = requireSession(context, sessionId);
    if (conversation.workspace.id === workspace.id) return false;
    requireMovableSession(context, sessionId);
    if (findLiveSession(context, sessionId))
      throw new Error(derivedT(context.locale, "moveBusy"));
    store.moveConversationToWorkspace(conversation, workspace);
    return true;
  });
  if (didMove) context.schedule();
}
