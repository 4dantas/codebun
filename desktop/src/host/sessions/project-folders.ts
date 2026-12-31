import { MACHINE_WORKSPACE_SOURCE } from "../../../../src/domain/workspace-scope";
import {
  canonical,
  identity,
  loadWorkspace,
  readWorkspaceFolder,
  within,
} from "../../../../src/adapters/workspace/load";
import { settledStates, type RootFolder, type Workspace } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { ProjectFolder } from "../../contracts/protocol";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { DesktopSession } from "../ports/session-port";
import { projectIdAt } from "./project-records";

export function loadProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  projectPath = context.currentWorkspaceSource(),
) {
  const store = context.core.store;
  if (projectPath === MACHINE_WORKSPACE_SOURCE) throw new Error(t("host.noFolder"));
  return loadWorkspace(projectPath, {
    allowUnavailable: true,
    allowMissingSource: true,
    savedFolders: store,
    workspaceIdAt: (source) => projectIdAt(store, source),
  });
}

export function isPrimaryFolder(workspace: Workspace, folder: RootFolder) {
  return !workspace.source && folder.id === workspace.folders[0]!.id;
}

export function projectFolders(workspace: Workspace): ProjectFolder[] {
  return workspace.folders.map((folder) => {
    const primary = isPrimaryFolder(workspace, folder);
    return {
      id: folder.id,
      name: folder.name,
      path: folder.path,
      available: folder.available,
      primary,
      removable: !primary && workspace.folders.length > 1,
    };
  });
}

export function liveSessionsOf<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  workspaceId: string,
) {
  return [...context.liveSessions()].filter(
    (session) => session.conversation.workspace.id === workspaceId && !session.closing,
  );
}

export function replaceWorkspaceOf(session: DesktopSession, workspace: Workspace) {
  session.conversation.workspace = workspace;
  session.store.saveConversation(session.conversation);
  session.notify();
}

export function requireNoOverlap(projectFolders: RootFolder[], folder: RootFolder) {
  const overlappingFolder = projectFolders.find(
    (root) =>
      root.id !== folder.id &&
      (within(folder.path, root.path) || within(root.path, folder.path)),
  );
  if (overlappingFolder)
    throw new Error(
      t("core.folderOverlapsProject", {
        folder: folder.path,
        other: overlappingFolder.path,
      }),
    );
}

export function availableRootId(folders: RootFolder[], activeRootId: string) {
  const active = folders.find((folder) => folder.id === activeRootId);
  if (active?.available) return activeRootId;
  return (folders.find((folder) => folder.available) ?? active ?? folders[0]!).id;
}

export async function addProjectFolder<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  projectPath = context.currentWorkspaceSource(),
) {
  if (context.isWelcomeScreen || projectPath === MACHINE_WORKSPACE_SOURCE) return false;
  const pickedPath = await context.options.pickFolder();
  if (!pickedPath) return false;
  const folder = await readWorkspaceFolder(pickedPath);
  if (!folder.available) throw new Error(t("core.folderUnavailable"));
  const workspace = await loadProject(context, projectPath);
  const isListed = workspace.folders.some((root) => root.id === folder.id);
  requireNoOverlap(workspace.folders, folder);
  if (!isListed) context.core.store.addWorkspaceFolder(workspace.id, folder.path);
  for (const session of liveSessionsOf(context, workspace.id)) {
    const current = session.conversation.workspace;
    const folders = current.folders.some((root) => root.id === folder.id)
      ? current.folders.map((root) => (root.id === folder.id ? { ...folder, name: root.name } : root))
      : [...current.folders, folder];
    replaceWorkspaceOf(session, { ...current, folders, activeRootId: availableRootId(folders, current.activeRootId) });
  }
  context.schedule();
  return !isListed;
}

export function isWorkingIn(session: DesktopSession, folderId: string) {
  const isActiveRootBusy =
    session.conversation.workspace.activeRootId === folderId &&
    (!!session.main.session || session.main.busy || session.switching);
  return (
    isActiveRootBusy ||
    session.tasks.some((task) => task.rootId === folderId && !settledStates.includes(task.state))
  );
}

export async function savedPathsOfFolder(savedPaths: string[], folderId: string) {
  const canonicalPaths = await Promise.all(savedPaths.map(canonical));
  return savedPaths.filter((_, position) => identity(canonicalPaths[position]!) === folderId);
}

export async function removeProjectFolder<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  folderId: string,
  projectPath = context.currentWorkspaceSource(),
) {
  const workspace = await loadProject(context, projectPath);
  const folder = workspace.folders.find((root) => root.id === folderId);
  if (!folder) throw new Error(t("cmd.folderNotFound"));
  const remainingFolders = workspace.folders.filter((root) => root.id !== folderId);
  if (isPrimaryFolder(workspace, folder) || !remainingFolders.length)
    throw new Error(t("core.folderRequired"));
  const sessions = liveSessionsOf(context, workspace.id);
  if (sessions.some((session) => isWorkingIn(session, folderId)))
    throw new Error(t("core.folderInUse", { folder: folder.name }));
  const store = context.core.store;
  store.removeWorkspaceFolders(
    workspace.id,
    await savedPathsOfFolder(
      store.savedWorkspaceFolders(workspace.id).map((saved) => saved.path),
      folderId,
    ),
  );
  for (const session of sessions) {
    const current = session.conversation.workspace;
    const folders = current.folders.filter((root) => root.id !== folderId);
    replaceWorkspaceOf(session, { ...current, folders, activeRootId: availableRootId(folders, current.activeRootId) });
  }
  context.schedule();
}
