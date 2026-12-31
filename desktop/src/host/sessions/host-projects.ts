import { githubProjectPrefix } from "../../../../src/application/github-accounts";
import { MACHINE_WORKSPACE_ID, MACHINE_WORKSPACE_SOURCE } from "../../../../src/domain/workspace-scope";
import { removeSessionGitArtifacts, sessionGitArtifacts } from "../../../../src/adapters/workspace/session-artifacts";
import { projectPolicyKey } from "../../../../src/application/execution-settings";
import { readWorkspaceFolder } from "../../../../src/adapters/workspace/load";
import { t } from "../../../../src/i18n/core";
import type { CommandInput } from "../../contracts/protocol";
import {
  projectSpace, assignProject, defaultSpaceId, readSpaces, spacesKey, allProjectsId, type WindowSpaces,
} from "./project-spaces";
import { derivedT } from "./derived-conversation";
import { working } from "./session-activity";
import type { HostCommandsContext } from "../ports/host-command-context";
import { workspaceKey, type Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import { type SavedProject, type PreferenceStore, savedProjects, saveProjects, setProjectArchived, savedProjectId, projectIdsByPath, projectIdAt, projectPathOf, recentPaths, saveRecentPaths, replaceProjectPath } from "./project-records";
import { loadProject, projectFolders, liveSessionsOf, replaceWorkspaceOf, requireNoOverlap, addProjectFolder, removeProjectFolder } from "./project-folders";
export { loadProject } from "./project-folders";
export { projectIdsByPath, projectIdAt, projectPathOf, addProject, projectSummaries, recentPaths } from "./project-records";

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

type ReorderRequest = CommandInput<"projectReorder">;

function moveVisibleProject(
  projects: SavedProject[],
  isVisible: (project: SavedProject) => boolean,
  { workspaceId, targetWorkspaceId }: ReorderRequest,
) {
  const positions: number[] = [];
  const visible: SavedProject[] = [];
  for (const [index, project] of projects.entries()) {
    if (!isVisible(project)) continue;
    positions.push(index);
    visible.push(project);
  }
  const source = visible.findIndex((project) => savedProjectId(project) === workspaceId);
  const target = visible.findIndex((project) => savedProjectId(project) === targetWorkspaceId);
  if (source < 0 || target < 0) return false;
  const [dragged] = visible.splice(source, 1);
  visible.splice(target, 0, dragged);
  visible.forEach((project, index) => { projects[positions[index]] = project; });
  return true;
}

function reorderProjects<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  request: ReorderRequest,
) {
  const { workspaceId, targetWorkspaceId, spaceId } = request;
  if (workspaceId === targetWorkspaceId) return;
  const { store, conversation } = context.core;
  const changed = store.writeSessionChanges(() => {
    const catalog = readSpaces(store);
    if (context.spaces.selectedId(catalog, conversation.workspace.id) !== spaceId) return false;
    const projects = savedProjects(store);
    const isVisible = (project: SavedProject) => !project.archived &&
      (spaceId === allProjectsId || projectSpace(catalog, savedProjectId(project)) === spaceId);
    if (!moveVisibleProject(projects, isVisible, request)) return false;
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
