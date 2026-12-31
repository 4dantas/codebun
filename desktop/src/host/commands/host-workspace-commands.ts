import { terminalScope } from "../sessions/machine-workspace";
import type { RootFolder } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import { discoverCommands, markRunning, processes } from "./project-commands";
import type { HostCommandsContext } from "../ports/host-command-context";

import { sessionMutationCommands } from "./session-mutations";
import { sessionWorkspaceId, projectPathOf, projectSummaries } from "../sessions/host-projects";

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
      const ofMessage = roots.flatMap((root) =>
        checkpoints
          .filter(
            (checkpoint) =>
              checkpoint.rootId === root.id &&
              checkpoint.messageId === messageId,
          )
          .sort((first, second) => first.number - second.number)
          .slice(0, 1),
      );
      return [
        ...ofMessage,
        ...checkpoints.filter((checkpoint) => checkpoint.undoesRestore && !ofMessage.includes(checkpoint)),
      ];
    },
    checkpointRestore: ({ ref, rootId }) =>
      context.core.restoreCheckpoint(String(ref), String(rootId)),
    checkpointReview: async ({ ref, rootId }) => {
      const core = context.core;
      const root = core.conversation.workspace.folders.find(
        (folder) => folder.id === rootId && folder.available,
      );
      if (!root?.repository) throw new Error(t("changes.checkpointNeedsGit"));
      const { patch, latin1Paths } = await core.reviewCheckpoint(root.repository, String(ref));
      return {
        latin1Paths,
        patch: patch.slice(0, reviewPatchLimit),
        truncated: patch.length > reviewPatchLimit,
      };
    },
  } satisfies Partial<Handlers>;
}

function sessionProjectPath<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  sessionId: string,
) {
  const workspace = context.core.store.conversation(sessionId)?.workspace;
  return (
    (workspace && projectPathOf(context.core.store, workspace.id)) ??
    context.parked.get(sessionId)?.source ??
    workspace?.source ??
    workspace?.folders[0]?.path ??
    context.currentWorkspaceSource()
  );
}

function emptySessionOfToday<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  source: string,
) {
  const store = context.core.store;
  const today = new Date().toDateString();
  return context
    .sessionList(sessionWorkspaceId(store, source))
    .find(
      (session) =>
        isIdleSession(session) &&
        new Date(session.createdAt).toDateString() === today &&
        isUntouchedSession(store, session.id),
    )?.id;
}

function isIdleSession(session: { running?: boolean; heldElsewhere?: boolean; archived?: boolean }) {
  return !session.running && !session.heldElsewhere && !session.archived;
}

function isUntouchedSession(store: DesktopSession["store"], sessionId: string) {
  return (
    !store.preference(`draft:${sessionId}`) &&
    (store.preference(`attachments:${sessionId}`) ?? "[]") === "[]" &&
    store.isConversationUndispatched(sessionId)
  );
}

function isAwaitingAttention<Summary extends ReturnType<HostCommandsContext<DesktopSession>["sessionList"]>[number]>(
  session: Summary,
  pending: ReadonlySet<string>,
) {
  if (session.current || session.archived || session.snoozed) return false;
  return session.waiting || session.state === "failed" || session.needsYou || pending.has(session.id);
}

function listPendingSessions<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const {store, conversation} = context.core;
  const pending = store.pendingSessionIds();
  const projects = projectSummaries(store,conversation.workspace.id)
    .filter(project => !project.archived && !project.missing);
  const names = new Map(projects.map(project => [project.workspaceId,project.name]));
  names.set(conversation.workspace.id,conversation.workspace.name);
  for (const {core} of context.parked.values()) {
    const workspace = core.conversation.workspace;
    names.set(workspace.id, workspace.name);
  }
  return [...names].flatMap(([workspaceId, name]) =>
    context
      .sessionList(workspaceId)
      .filter((session) => isAwaitingAttention(session, pending))
      .map((session) => ({ ...session, project: name })),
  );
}

export function sessionCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  let pendingSessionNew: Promise<void> | undefined;
  return {
    sessions: () => context.sessionList(),
    pendingSessions: () => listPendingSessions(context),
    sessionOpen: ({ id }) => {
      const { store } = context.core;
      store.setSessionArchived(id, false);
      store.setSessionSnoozed(id, false);
      store.acknowledgeFollowUp(id);
      return context.openWorkspace(sessionProjectPath(context, id), id);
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
    ...sessionMutationCommands(context),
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
  } satisfies Partial<Handlers>;
}

export function workspaceCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    workspaces: () => context.recentWorkspaces(),
    workspaceOpen: ({ path }) => context.openWorkspace(path, "last"),
    workspacePick: async () => {
      const path = await context.options.pickFolder();
      if (!path) return false;
      await context.openWorkspace(path, "last", { focus: path });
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
          { mode: conversation.mode, rootId: id },
        );
      }),
  } satisfies Partial<Handlers>;
}

type ProjectCommandContext<Session extends DesktopSession> = Pick<
  HostCommandsContext<Session>,
  "core" | "locale" | "terminals" | "containers"
>;

export function projectCommandHandlers<Session extends DesktopSession>(
  context: ProjectCommandContext<Session>,
) {
  return {
    projectCommands: () => listProjectCommands(context),
    projectCommandRun: (input) => runProjectCommand(context, input),
    containers: () =>
      context.containers.list(context.core.conversation.workspace.folders),
    containerAction: (input) =>
      context.containers.action(
        context.core.conversation.workspace.folders,
        input,
      ),
  } satisfies Partial<Handlers>;
}

function hideOwnTerminalProcesses(
  project: Awaited<ReturnType<typeof discoverCommands>>,
  root: RootFolder,
  ownTerminals: { cwd?: string; commandId?: string }[],
) {
  for (const command of project.commands)
    if (
      ownTerminals.some(
        (terminal) => terminal.cwd === root.path && terminal.commandId === command.id,
      )
    )
      delete command.pid;
}

async function listProjectCommands<Session extends DesktopSession>(
  context: ProjectCommandContext<Session>,
) {
  const systemProcesses = await processes();
  const ownTerminals = context.terminals
    .list(terminalScope(context.core.conversation.workspace))
    .filter((terminal) => terminal.commandExitCode === undefined && terminal.exitCode === undefined);
  return Promise.all(
    context.core.conversation.workspace.folders.map(async (root) => {
      const project = markRunning(
        await discoverCommands(root, context.locale),
        systemProcesses,
      );
      hideOwnTerminalProcesses(project, root, ownTerminals);
      return project;
    }),
  );
}

async function findProjectCommand<Session extends DesktopSession>(
  context: ProjectCommandContext<Session>,
  { rootId, id }: Parameters<Handlers["projectCommandRun"]>[0],
) {
  const core = context.core;
  const root = core.conversation.workspace.folders.find((folder) => folder.id === rootId);
  if (!root?.available) throw new Error(t("workspace.activeUnavailable"));
  const project = await discoverCommands(root, context.locale);
  if (core !== context.core || core.closing || !core.conversation.workspace.folders.includes(root))
    throw new Error(t("workspace.activeUnavailable"));
  const command = project.commands.find((candidate) => candidate.id === id);
  if (!command) throw new Error(t("project.commands.unavailable"));
  return { core, root, command };
}

async function runProjectCommand<Session extends DesktopSession>(
  context: ProjectCommandContext<Session>,
  input: Parameters<Handlers["projectCommandRun"]>[0],
) {
  const { core, root, command } = await findProjectCommand(context, input);
  const { rootId, id } = input;
  const workspaceId = terminalScope(core.conversation.workspace);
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
}

async function rootCheckpoints(core: DesktopSession, root: RootFolder) {
  return (await core.listCheckpoints(root.id)).map((checkpoint) => ({
    ref: checkpoint.ref,
    number: checkpoint.number,
    createdAt: checkpoint.createdAt,
    undoesRestore: checkpoint.undoesRestore,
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
