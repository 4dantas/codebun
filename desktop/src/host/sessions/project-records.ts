import { existsSync } from "node:fs";
import { basename } from "node:path";
import { identity } from "../../../../src/adapters/workspace/load";
import type { ProjectSummary } from "../../contracts/protocol";
import { projectsKey, recentsKey, workspaceKey } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

export interface SavedProject {
  path: string;
  id?: string;
  archived?: boolean;
}

export type PreferenceStore = Pick<
  DesktopSession["store"],
  "preference" | "setPreference" | "deletePreference" | "hasImportedWorkspaceFile"
>;

export function savedProjects(store: Pick<PreferenceStore, "preference">): SavedProject[] {
  try {
    const saved: unknown = JSON.parse(store.preference(projectsKey) || "[]");
    return Array.isArray(saved)
      ? saved.filter((project) => typeof project?.path === "string")
      : [];
  } catch {
    return [];
  }
}

export function saveProjects(store: PreferenceStore, projects: SavedProject[]) {
  store.setPreference(projectsKey, JSON.stringify(projects));
}

export function setProjectArchived(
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

export const savedProjectId = (project: SavedProject) => project.id ?? identity(project.path);

export function projectIdsByPath(store: Pick<PreferenceStore, "preference">) {
  return new Map(savedProjects(store).map((project) => [project.path, savedProjectId(project)]));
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

export function isProjectMissing(store: PreferenceStore, project: SavedProject) {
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

export function recentPaths(store: Pick<PreferenceStore, "preference">): string[] {
  try {
    const paths: unknown = JSON.parse(store.preference(recentsKey) || "[]");
    return Array.isArray(paths) ? paths.filter((path) => typeof path === "string") : [];
  } catch {
    return [];
  }
}

export function saveRecentPaths(store: PreferenceStore, paths: string[]) {
  store.setPreference(recentsKey, JSON.stringify(paths));
}

export function replaceProjectPath(store: PreferenceStore, project: SavedProject, relocatedPath: string) {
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
