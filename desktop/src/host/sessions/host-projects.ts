import { basename } from "node:path";
import { identity } from "../../../../src/adapters/workspace/load";
import type { ProjectSummary } from "../../contracts/protocol";
import { derivedT } from "./derived-conversation";
import type { HostCommandsContext } from "../ports/host-command-context";
import { projectsKey, type Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

interface SavedProject {
  path: string;
  archived?: boolean;
}

type PreferenceStore = Pick<DesktopSession["store"], "preference" | "setPreference">;

function savedProjects(store: PreferenceStore): SavedProject[] {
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
      project.path === path ? { path, archived } : project,
    ),
  );
}

export function addProject(store: PreferenceStore, path: string) {
  if (savedProjects(store).some((project) => project.path === path))
    setProjectArchived(store, path, false);
  else saveProjects(store, [...savedProjects(store), { path }]);
}

export function projectSummaries(
  store: PreferenceStore,
  openWorkspaceId: string | undefined,
): ProjectSummary[] {
  return savedProjects(store)
    .map(({ path, archived }) => {
      const workspaceId = identity(path);
      return {
        path,
        workspaceId,
        name: basename(path).replace(/\.code-workspace$/, ""),
        archived: !!archived,
        current: workspaceId === openWorkspaceId,
      };
    })
    .sort((first, second) => Number(first.archived) - Number(second.archived));
}

export function sidebarProjectCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    projectSessions: ({ path }) => context.sessionList(identity(path)),
    projectArchive: ({ path, archived }) => {
      setProjectArchived(context.core.store, path, archived === true);
      context.schedule();
    },
    projectRemove: ({ path }) => {
      removeProject(context, path);
      context.schedule();
    },
  } satisfies Partial<Handlers>;
}

function removeProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  path: string,
) {
  const { store, conversation } = context.core;
  const workspaceId = identity(path);
  if (workspaceId === conversation.workspace.id)
    throw new Error(derivedT(context.locale, "removeCurrentProject"));
  const sessions = context.sessionList(workspaceId);
  if (sessions.some((session) => session.running || session.heldElsewhere))
    throw new Error(derivedT(context.locale, "deleteBusy"));
  store.deletePreferences(`workspace-folders:${workspaceId}`);
  for (const session of sessions) store.deleteConversation(session.id);
  for (const folder of store.folders(workspaceId)) store.deleteFolder(folder.id);
  saveProjects(
    store,
    savedProjects(store).filter((project) => project.path !== path),
  );
}
