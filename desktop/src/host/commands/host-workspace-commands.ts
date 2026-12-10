import type { RootFolder } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import {
  enclosingWorkspace,
  findWorkspaces,
  identity,
  readWorkspaceFolder,
} from "../../../../src/adapters/workspace/load";
import { derivedT } from "../sessions/derived-conversation";
import type { Handlers } from "../ports/host-ports";
import { discoverCommands, markRunning, processes } from "./project-commands";
import type { HostCommandsContext } from "../ports/host-command-context";

const reviewPatchLimit = 500_000;

export function checkpointCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    checkpointList: async ({ messageId }) => {
      const core = context.core;
      const roots = core.conversation.workspace.folders.filter(
        (root) => root.available && root.repository,
      );
      const checkpointsByRoot = await Promise.all(
        roots.map((root) => rootCheckpoints(core, root)),
      );
      const checkpoints = checkpointsByRoot.flat();
      if (messageId === undefined) return checkpoints;
      return roots.flatMap((root) =>
        checkpoints
          .filter(
            (checkpoint) =>
              checkpoint.rootId === root.id &&
              checkpoint.messageId === messageId,
          )
          .sort((first, second) => first.number - second.number)
          .slice(0, 1),
      );
    },
    checkpointRestore: ({ ref, rootId }) =>
      context.core.restoreCheckpoint(String(ref), String(rootId)),
    checkpointReview: async ({ ref, rootId }) => {
      const core = context.core;
      const root = core.conversation.workspace.folders.find(
        (folder) => folder.id === rootId && folder.available,
      );
      if (!root?.repository) throw new Error(t("changes.checkpointNeedsGit"));
      const patch = await core.reviewCheckpoint(root.repository, String(ref));
      return {
        patch: patch.slice(0, reviewPatchLimit),
        truncated: patch.length > reviewPatchLimit,
      };
    },
  } satisfies Partial<Handlers>;
}

function emptySessionOfToday<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  source: string,
) {
  const store = context.core.store;
  const today = new Date().toDateString();
  return context
    .sessionList(identity(source))
    .find(
      (session) =>
        !session.running &&
        !session.heldElsewhere &&
        !session.archived &&
        new Date(session.createdAt).toDateString() === today &&
        !store.preference(`draft:${session.id}`) &&
        store.isConversationUndispatched(session.id),
    )?.id;
}

export function sessionCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  let pendingSessionNew: Promise<void> | undefined;
  return {
    sessions: () => context.sessionList(),
    sessionOpen: ({ id }) => {
      if (context.core.store.isSessionArchived(id))
        context.core.store.setSessionArchived(id, false);
      return context.openWorkspace(
        context.parked.get(id)?.source ??
          context.core.store.conversation(id)?.workspace.source ??
          context.core.store.conversation(id)?.workspace.folders[0]?.path ??
          context.currentWorkspaceSource(),
        id,
      );
    },
    sessionNew: (input) => {
      const openEmptyOrNewSession = () => {
        const source = input?.path ?? context.currentWorkspaceSource();
        return context.openWorkspace(
          source,
          emptySessionOfToday(context, source) ?? "new",
        );
      };
      const opening = pendingSessionNew
        ? pendingSessionNew.then(openEmptyOrNewSession)
        : openEmptyOrNewSession();
      const settled = opening
        .catch(() => {})
        .then(() => {
          if (pendingSessionNew === settled) pendingSessionNew = undefined;
        });
      pendingSessionNew = settled;
      return opening;
    },
    sessionDerive: (input) => context.deriveSession(input),
    sessionDuplicate: ({ id }) => context.duplicateSession(id),
    sessionRename: ({ id, title }) => {
      const validTitle = context.validSessionName(title);
      const { store, conversation } = context.core;
      const renamedConversation =
        id === conversation.id
          ? conversation
          : (context.parked.get(id)?.core.conversation ??
            store.conversation(id));
      if (
        !renamedConversation ||
        renamedConversation.workspace.id !== conversation.workspace.id
      )
        throw new Error(derivedT(context.locale, "noSession"));
      renamedConversation.title = validTitle;
      store.saveConversation(renamedConversation);
      context.schedule();
    },
    sessionFolders: () =>
      context.core.store.folders(context.core.conversation.workspace.id),
    sessionFolderCreate: ({ name }) => ({
      id: context.core.store.createFolder(
        context.core.conversation.workspace.id,
        context.validSessionName(name),
      ),
    }),
    sessionFolderRename: ({ id, name }) =>
      context.core.store.renameFolder(
        context.existingFolderId(id),
        context.validSessionName(name),
      ),
    sessionFolderDelete: ({ id }) => {
      context.core.store.deleteFolder(context.existingFolderId(id));
      context.schedule();
    },
    sessionMove: ({ id, folder }) => {
      const store = requireSessionInCurrentWorkspace(context, id);
      store.moveSession(
        id,
        folder === null ? null : context.existingFolderId(folder),
      );
      context.schedule();
    },
    setSessionStarred: ({ id, starred }) => {
      const store = requireSessionInCurrentWorkspace(context, id);
      store.setSessionStar(id, starred === true);
      context.schedule();
    },
    sessionArchive: ({ id, archived }) => {
      const store = requireSessionInCurrentWorkspace(context, id);
      store.setSessionArchived(id, archived === true);
      context.schedule();
    },
    sessionDelete: async ({ id }) => {
      const session = context
        .sessionList()
        .find((summary) => summary.id === id);
      if (!session) throw new Error(derivedT(context.locale, "noSession"));
      if (session.running || session.heldElsewhere)
        throw new Error(derivedT(context.locale, "deleteBusy"));
      if (session.current)
        await context.openWorkspace(context.currentWorkspaceSource(), "new");
      if (context.core.conversation.id === id || context.parked.has(id))
        throw new Error(derivedT(context.locale, "deleteBusy"));
      context.core.store.deleteConversation(id);
      context.schedule();
    },
  } satisfies Partial<Handlers>;
}

function requireSessionInCurrentWorkspace<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  const { store, conversation } = context.core;
  if (store.conversation(sessionId)?.workspace.id !== conversation.workspace.id)
    throw new Error(derivedT(context.locale, "noSession"));
  return store;
}

export function workspaceCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    workspaces: async () => [
      ...new Set([
        ...context.recentWorkspaces(),
        ...(await findWorkspaces(context.currentWorkspaceSource()).catch(
          () => [],
        )),
      ]),
    ],
    workspaceOpen: ({ path }) => context.openWorkspace(path, "last"),
    workspaceAddFolder: async () => {
      const core = context.core;
      if (context.isWelcomeScreen) return false;
      const path = await context.options.pickFolder();
      if (!path) return false;
      const folder = await readWorkspaceFolder(path);
      if (core !== context.core || core.closing) return false;
      if (!folder.available) throw new Error(t("core.folderUnavailable"));
      const workspace = core.conversation.workspace;
      const existing = workspace.folders.find((root) => root.id === folder.id);
      if (existing?.available) return false;
      if (!existing) core.store.addWorkspaceFolder(workspace.id, folder.path);
      for (const session of context.liveSessions()) {
        const current = session.conversation.workspace;
        if (current.id !== workspace.id || session.closing) continue;
        const folders = current.folders.some((root) => root.id === folder.id)
          ? current.folders.map((root) => root.id === folder.id ? { ...folder, name: root.name } : root)
          : [...current.folders, folder];
        session.conversation.workspace = { ...current, folders };
        session.store.saveConversation(session.conversation);
        session.notify();
      }
      return true;
    },
    workspacePick: async () => {
      const path = await context.options.pickFolder();
      if (!path) return false;
      await context.openWorkspace(
        (await enclosingWorkspace(path).catch(() => undefined)) || path,
        "last",
        path,
      );
      return true;
    },
    rootSelect: ({ id }) =>
      context.runCommand(async () => {
        const conversation = context.core.conversation;
        const root = conversation.workspace.folders.find(
          (folder) => folder.id === id,
        );
        if (!root?.available) throw new Error(t("workspace.activeUnavailable"));
        if (id === conversation.workspace.activeRootId) return;
        if (
          !context.core.main.session &&
          !context.core.main.busy &&
          !context.core.switching
        ) {
          conversation.workspace = {
            ...conversation.workspace,
            activeRootId: id,
          };
          context.core.store.saveConversation(conversation);
          context.core.notify();
          return;
        }
        return context.core.switch(
          conversation.engine,
          conversation.mode,
          undefined,
          id,
        );
      }),
  } satisfies Partial<Handlers>;
}

export function projectCommandHandlers<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    projectCommands: async () => {
      const systemProcesses = await processes();
      const ownTerminals = context.terminals
        .list(context.core.conversation.workspace.id)
        .filter((terminal) => terminal.commandExitCode === undefined && terminal.exitCode === undefined);
      return Promise.all(
        context.core.conversation.workspace.folders.map(async (root) => {
          const project = markRunning(
            await discoverCommands(root, context.locale),
            systemProcesses,
          );
          for (const command of project.commands)
            if (
              ownTerminals.some(
                (terminal) =>
                  terminal.cwd === root.path &&
                  terminal.commandId === command.id,
              )
            )
              delete command.pid;
          return project;
        }),
      );
    },
    projectCommandRun: async ({ rootId, id }) => {
      const core = context.core;
      const root = context.project(rootId);
      const project = await discoverCommands(root, context.locale);
      if (core !== context.core)
        throw new Error(t("workspace.activeUnavailable"));
      const command = project.commands.find((candidate) => candidate.id === id);
      if (!command) throw new Error(t("project.commands.unavailable"));
      const workspaceId = core.conversation.workspace.id;
      const matchingTerminals = context.terminals
        .list(workspaceId)
        .filter(
          (terminal) => terminal.cwd === root.path && terminal.commandId === id,
        );
      const runningTerminal = matchingTerminals.find(
        (terminal) => terminal.commandExitCode === undefined && terminal.exitCode === undefined,
      );
      if (runningTerminal) return runningTerminal;
      const { terminal } = context.terminals.open({
        command: command.command,
        cwd: root.path,
        title: `${root.name} · ${command.name}`,
        rootId,
        workspaceId,
        commandId: id,
        kind: "command",
        hidden: true,
      });
      for (const previousTerminal of matchingTerminals)
        if (previousTerminal.hidden)
          context.terminals.close(previousTerminal.id, workspaceId);
      return terminal;
    },
    containers: () =>
      context.containers.list(context.core.conversation.workspace.folders),
    containerAction: (input) =>
      context.containers.action(
        context.core.conversation.workspace.folders,
        input,
      ),
  } satisfies Partial<Handlers>;
}

async function rootCheckpoints(core: DesktopSession, root: RootFolder) {
  return (await core.listCheckpoints(root.id)).map((checkpoint) => ({
    ref: checkpoint.ref,
    number: checkpoint.number,
    createdAt: checkpoint.createdAt,
    rootId: root.id,
    rootName: root.name,
    messageId:
      Number(
        core.store.preference(
          `checkpoint-message:${core.conversation.id}:${root.repository}:${checkpoint.ref}`,
        ),
      ) || undefined,
  }));
}
