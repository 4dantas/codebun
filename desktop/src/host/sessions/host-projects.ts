import { githubProjectPrefix } from "../../../../src/application/github-accounts";
import { MACHINE_WORKSPACE_ID, MACHINE_WORKSPACE_SOURCE } from "../../../../src/domain/workspace-scope";
import { removeSessionGitArtifacts, sessionGitArtifacts } from "../../../../src/adapters/workspace/session-artifacts";
import { projectPolicyKey } from "../../../../src/application/execution-settings";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
  canonical,
  identity,
  loadWorkspace,
  readWorkspaceFolder,
  within,
} from "../../../../src/adapters/workspace/load";
import { settledStates, type RootFolder, type Workspace } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { CommandInput, ProjectFolder, ProjectSummary } from "../../contracts/protocol";
import {
  projectSpace, assignProject, defaultSpaceId, readSpaces, spacesKey, allProjectsId, type WindowSpaces,
} from "./project-spaces";
import { derivedT } from "./derived-conversation";
import { working } from "./session-activity";
import type { HostCommandsContext } from "../ports/host-command-context";
import { projectsKey, recentsKey, workspaceKey, type Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

interface SavedProject {
  path: string;
  id?: string;
  archived?: boolean;
}

type PreferenceStore = Pick<
  DesktopSession["store"],
  "preference" | "setPreference" | "deletePreference" | "hasImportedWorkspaceFile"
>;

function savedProjects(store: Pick<PreferenceStore, "preference">): SavedProject[] {
  try {
    const saved: unknown = JSON.parse(store.preference(projectsKey) || "[]");
    return Array.isArray(saved)
      ? saved.filter((project) => typeof project?.path === "string")
      : [];
  } catch {
    return [];
  }
}

function saveProjects(store: PreferenceStore, projects: SavedProject[]) {
  store.setPreference(projectsKey, JSON.stringify(projects));
}

function setProjectArchived(
  store: PreferenceStore,
  path: string,
  archived: boolean,
) {
  saveProjects(
    store,
    savedProjects(store).map((project) =>
      project.path === path ? { ...project, archived } : project,
    ),
  );
}

const savedProjectId = (project: SavedProject) => project.id ?? identity(project.path);

export function projectIdsByPath(store: Pick<PreferenceStore, "preference">) {
  return new Map(savedProjects(store).map((project) => [project.path, savedProjectId(project)]));
}

export function projectsInSpace(core: Pick<DesktopSession, "conversation" | "store">, spaces?: WindowSpaces) {
  const workspaceId = core.conversation.workspace.id;
  const catalog = readSpaces(core.store);
  const selected = spaces?.selectedId(catalog, workspaceId) ?? projectSpace(catalog, workspaceId);
  const projects = new Set(projectIdsByPath(core.store).values());
  if (workspaceId !== MACHINE_WORKSPACE_ID) projects.add(workspaceId);
  return [...projects].filter((projectId) => selected === allProjectsId || projectSpace(catalog, projectId) === selected);
}

export function promptHistoryWorkspaces(core: Pick<DesktopSession, "conversation" | "store">) {
  return core.conversation.workspace.id === MACHINE_WORKSPACE_ID ? [MACHINE_WORKSPACE_ID] : projectsInSpace(core);
}

export function sessionWorkspaceId(store: PreferenceStore, source: string) {
  return source === MACHINE_WORKSPACE_SOURCE ? MACHINE_WORKSPACE_ID : projectIdAt(store, source);
}

export function projectIdAt(store: PreferenceStore, path: string) {
  const projects = savedProjects(store);
  const savedProject = projects.find((project) => project.path === path);
  if (savedProject) return savedProjectId(savedProject);
  const takenIds = new Set(projects.map(savedProjectId));
  let projectId = identity(path);
  while (takenIds.has(projectId)) projectId = identity(`${projectId}:${path}`);
  return projectId;
}

export function projectPathOf(store: PreferenceStore, workspaceId: string) {
  return savedProjects(store).find((project) => savedProjectId(project) === workspaceId)?.path;
}

export function addProject(store: PreferenceStore, path: string) {
  if (savedProjects(store).some((project) => project.path === path))
    return setProjectArchived(store, path, false);
  const id = projectIdAt(store, path);
  saveProjects(store, [...savedProjects(store), id === identity(path) ? { path } : { path, id }]);
}

function isProjectMissing(store: PreferenceStore, project: SavedProject) {
  return !existsSync(project.path) && !store.hasImportedWorkspaceFile(savedProjectId(project));
}

export function projectSummaries(
  store: PreferenceStore,
  openWorkspaceId: string | undefined,
): ProjectSummary[] {
  return savedProjects(store)
    .map((project) => {
      const workspaceId = savedProjectId(project);
      return {
        path: project.path,
        workspaceId,
        name: basename(project.path).replace(/\.code-workspace$/, ""),
        archived: !!project.archived,
        current: workspaceId === openWorkspaceId,
        missing: isProjectMissing(store, project) || undefined,
      };
    })
    .sort((first, second) => Number(first.archived) - Number(second.archived));
}

function reorderProjects<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  { workspaceId, targetWorkspaceId, spaceId }: CommandInput<"projectReorder">,
) {
  if (workspaceId === targetWorkspaceId) return;
  const { store, conversation } = context.core;
  const changed = store.writeSessionChanges(() => {
    const catalog = readSpaces(store);
    if (context.spaces.selectedId(catalog, conversation.workspace.id) !== spaceId) return false;
    const projects = savedProjects(store);
    const positions: number[] = [];
    const visible: SavedProject[] = [];
    for (const [index, project] of projects.entries()) {
      if (project.archived) continue;
      if (spaceId !== allProjectsId && projectSpace(catalog, savedProjectId(project)) !== spaceId) continue;
      positions.push(index);
      visible.push(project);
    }
    const source = visible.findIndex((project) => savedProjectId(project) === workspaceId);
    const target = visible.findIndex((project) => savedProjectId(project) === targetWorkspaceId);
    if (source < 0 || target < 0) return false;
    const [dragged] = visible.splice(source, 1);
    visible.splice(target, 0, dragged);
    visible.forEach((project, index) => { projects[positions[index]] = project; });
    saveProjects(store, projects);
    return true;
  });
  if (changed) context.schedule();
}

export function sidebarProjectCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    projectReorder: (input) => reorderProjects(context, input),
    projectSessions: ({ path }) => context.sessionList(sessionWorkspaceId(context.core.store, path)),
    projectArchive: async ({ path, archived, workspaceId }) => {
      const projectId = requireSavedProject(context.core.store, path, workspaceId);
      if (archived && projectId === context.core.conversation.workspace.id)
        await context.openWorkspace(MACHINE_WORKSPACE_SOURCE, "last");
      const { store } = context.core;
      store.writeSessionChanges(() => {
        requireSavedProject(store, path, projectId);
        setProjectArchived(store, path, archived === true);
      });
      context.schedule();
    },
    projectRemove: ({ path, workspaceId }) => removeProject(context, path, workspaceId),
    projectRelocate: ({ path }) => relocateProject(context, path),
    projectFolders: async (input) => projectFolders(await loadProject(context, input?.path)),
    projectFolderAdd: (input) => addProjectFolder(context, input?.path),
    projectFolderRemove: ({ path, id }) => removeProjectFolder(context, id, path),
  } satisfies Partial<Handlers>;
}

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

function isPrimaryFolder(workspace: Workspace, folder: RootFolder) {
  return !workspace.source && folder.id === workspace.folders[0]!.id;
}

function projectFolders(workspace: Workspace): ProjectFolder[] {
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

function liveSessionsOf<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  workspaceId: string,
) {
  return [...context.liveSessions()].filter(
    (session) => session.conversation.workspace.id === workspaceId && !session.closing,
  );
}

function replaceWorkspaceOf(session: DesktopSession, workspace: Workspace) {
  session.conversation.workspace = workspace;
  session.store.saveConversation(session.conversation);
  session.notify();
}

function requireNoOverlap(projectFolders: RootFolder[], folder: RootFolder) {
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

function availableRootId(folders: RootFolder[], activeRootId: string) {
  const active = folders.find((folder) => folder.id === activeRootId);
  if (active?.available) return activeRootId;
  return (folders.find((folder) => folder.available) ?? active ?? folders[0]!).id;
}

async function addProjectFolder<Session extends DesktopSession>(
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

function isWorkingIn(session: DesktopSession, folderId: string) {
  const isActiveRootBusy =
    session.conversation.workspace.activeRootId === folderId &&
    (!!session.main.session || session.main.busy || session.switching);
  return (
    isActiveRootBusy ||
    session.tasks.some((task) => task.rootId === folderId && !settledStates.includes(task.state))
  );
}

async function savedPathsOfFolder(savedPaths: string[], folderId: string) {
  const canonicalPaths = await Promise.all(savedPaths.map(canonical));
  return savedPaths.filter((_, position) => identity(canonicalPaths[position]!) === folderId);
}

async function removeProjectFolder<Session extends DesktopSession>(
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

function requireSavedProject(store: PreferenceStore, path: string, expectedId?: string) {
  const workspaceId = projectIdsByPath(store).get(path);
  if (!workspaceId || (expectedId !== undefined && workspaceId !== expectedId))
    throw new Error(t("core.projectNotSaved"));
  return workspaceId;
}

function requireIdleProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  workspaceId: string,
) {
  const sessions = context.sessionList(workspaceId);
  const busy = sessions.find((session) => session.running || (session.current && working(context.core)));
  if (busy) throw new Error(derivedT(context.locale, "projectRunning", { title: busy.title }));
  const held = sessions.find((session) => session.heldElsewhere);
  if (held) throw new Error(derivedT(context.locale, "projectHeld", { title: held.title }));
  if (sessions.some((session) => context.parked.has(session.id)))
    throw new Error(derivedT(context.locale, "projectClosing"));
  return sessions;
}

async function removeProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  path: string,
  expectedId?: string,
) {
  const { store } = context.core;
  if (expectedId === undefined && !projectIdsByPath(store).has(path)) {
    saveRecentPaths(store, recentPaths(store).filter((recent) => recent !== path));
    context.schedule();
    return;
  }
  const workspaceId = requireSavedProject(store, path, expectedId);
  if (workspaceId === context.core.conversation.workspace.id) {
    requireIdleProject(context, workspaceId);
    const { id, title } = context.core.conversation;
    await context.openWorkspace(MACHINE_WORKSPACE_SOURCE, "last");
    if (context.parked.has(id)) {
      if (context.core.conversation.workspace.id === MACHINE_WORKSPACE_ID &&
          projectPathOf(context.core.store, workspaceId) === path)
        await context.openWorkspace(path, id);
      throw new Error(derivedT(context.locale, "projectRunning", { title }));
    }
  }
  const artifacts = context.core.store.writeSessionChanges(() =>
    deleteProjectRecords(context, path, workspaceId),
  );
  context.schedule();
  await removeSessionGitArtifacts(...artifacts);
}

function deleteProjectRecords<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  path: string,
  workspaceId: string,
) {
  const { store, conversation } = context.core;
  if (workspaceId === conversation.workspace.id)
    throw new Error(derivedT(context.locale, "removeCurrentProject"));
  requireSavedProject(store, path, workspaceId);
  const sessions = requireIdleProject(context, workspaceId);
  store.deletePreference(projectPolicyKey(workspaceId));
  store.deletePreference(`execution-settings:project:${workspaceId}`);
  store.deletePreferences(`workspace-folders:${workspaceId}`);
  store.deletePreferences(githubProjectPrefix(workspaceId));
  const artifacts = sessions.map((session) => sessionGitArtifacts(store, session.id));
  for (const session of sessions) store.deleteConversation(session.id);
  for (const folder of store.folders(workspaceId)) store.deleteFolder(folder.id);
  saveProjects(
    store,
    savedProjects(store).filter((project) => project.path !== path),
  );
  saveRecentPaths(
    store,
    recentPaths(store).filter((recentPath) => recentPath !== path),
  );
  if (store.preference(workspaceKey) === path) store.deletePreference(workspaceKey);
  const catalog = readSpaces(store);
  if (catalog.membership[workspaceId]) {
    assignProject(catalog, workspaceId, defaultSpaceId);
    store.setPreference(spacesKey, JSON.stringify(catalog));
  }
  return artifacts;
}

export function recentPaths(store: Pick<PreferenceStore, "preference">): string[] {
  try {
    const paths: unknown = JSON.parse(store.preference(recentsKey) || "[]");
    return Array.isArray(paths) ? paths.filter((path) => typeof path === "string") : [];
  } catch {
    return [];
  }
}

function saveRecentPaths(store: PreferenceStore, paths: string[]) {
  store.setPreference(recentsKey, JSON.stringify(paths));
}

async function relocateProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  projectPath: string,
) {
  const store = context.core.store;
  const project = savedProjects(store).find((saved) => saved.path === projectPath);
  if (!project) throw new Error(t("core.projectNotSaved"));
  const pickedPath = await context.options.pickFolder();
  if (!pickedPath) return null;
  const folder = await readWorkspaceFolder(pickedPath);
  if (!folder.available) throw new Error(t("core.folderUnavailable"));
  if (folder.path === projectPath) return { path: projectPath };
  if (savedProjects(store).some((saved) => saved.path === folder.path))
    throw new Error(t("core.projectAlreadySaved", { folder: folder.path }));
  const extraFolders = (await loadProject(context, projectPath)).folders.slice(1);
  requireNoOverlap(extraFolders, folder);
  replaceProjectPath(store, project, folder.path);
  const relocatedWorkspace = await loadProject(context, folder.path);
  for (const session of liveSessionsOf(context, relocatedWorkspace.id))
    replaceWorkspaceOf(session, { ...relocatedWorkspace });
  context.schedule();
  return { path: folder.path };
}

function replaceProjectPath(store: PreferenceStore, project: SavedProject, relocatedPath: string) {
  saveProjects(
    store,
    savedProjects(store).map((saved) =>
      saved.path === project.path
        ? { ...saved, path: relocatedPath, id: savedProjectId(project) }
        : saved,
    ),
  );
  saveRecentPaths(
    store,
    recentPaths(store).map((recentPath) => (recentPath === project.path ? relocatedPath : recentPath)),
  );
  if (store.preference(workspaceKey) === project.path) store.setPreference(workspaceKey, relocatedPath);
}
