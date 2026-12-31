import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { activeRoot } from "../../../../src/domain/workspace";
import type { DesktopSession } from "../ports/session-port";
import { recentsKey, workspaceKey } from "../ports/host-ports";
import { allProjectsId, assignProject, defaultSpaceId, projectSpace, readSpaces, spacesKey } from "../sessions/project-spaces";
import { addProject, recentPaths, projectIdsByPath } from "../sessions/host-projects";
import { type HostWindowContext } from "./host-window";

const maxRecentWorkspaces = 12;

export interface WorkspaceTarget {
  focus?: string;
  spaceId?: string;
}

export async function openWorkspace<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  path: string,
  resume: "last" | "new" | (string & {}),
  target: WorkspaceTarget = {},
): Promise<void> {
  const current = context.core;
  const selected = current && !context.isWelcomeScreen
    ? context.spaces.selectedId(readSpaces(current.store), current.conversation.workspace.id)
    : defaultSpaceId;
  if (current && !context.isWelcomeScreen) context.spaces.remember(current);
  await context.open(path, resume, target.focus);
  const { store } = context.core;
  store.writeSessionChanges(() => {
    rememberProject(context, target.spaceId ?? selected);
    if (target.spaceId) context.spaces.selectSpace(store, target.spaceId);
  });
  context.isWelcomeScreen = false;
  if (context.isPageListening) context.push();
  context.schedule();
}

export function rememberProject<Session extends DesktopSession>(context: HostWindowContext<Session>, selected: string) {
  const { store, conversation } = context.core;
  const source = currentWorkspaceSource(context);
  if (conversation.workspace.id === MACHINE_WORKSPACE_ID) {
    store.setPreference(workspaceKey, source);
    context.spaces.remember(context.core);
    if (selected !== allProjectsId) context.spaces.browse(selected, conversation.workspace.id);
    return;
  }
  const catalog = readSpaces(store);
  const paths = projectIdsByPath(store);
  if (!paths.has(source) && selected !== allProjectsId && selected !== defaultSpaceId &&
      catalog.spaces.some((space) => space.id === selected)) {
    assignProject(catalog, conversation.workspace.id, selected);
    store.setPreference(spacesKey, JSON.stringify(catalog));
  }
  addProject(store, source);
  store.setPreference(workspaceKey, source);
  const recents = [source, ...recentPaths(store).filter((recent) => recent !== source)];
  const counts = new Map<string, number>();
  paths.set(source, conversation.workspace.id);
  const retained = recents.filter((path) => {
    const spaceId = projectSpace(catalog, paths.get(path) ?? "");
    const count = (counts.get(spaceId) ?? 0) + 1;
    counts.set(spaceId, count);
    return count <= maxRecentWorkspaces;
  });
  store.setPreference(recentsKey, JSON.stringify(retained));
  context.spaces.remember(context.core);
}

export function recentWorkspaces<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): string[] {
  const { store, conversation } = context.core;
  const catalog = readSpaces(store);
  const selected = context.spaces.selectedId(catalog, conversation.workspace.id);
  const paths = projectIdsByPath(store);
  return recentPaths(store)
    .filter((path) => selected === allProjectsId || projectSpace(catalog, paths.get(path) ?? "") === selected)
    .slice(0, maxRecentWorkspaces);
}

export function currentWorkspaceSource<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): string {
  const workspace = context.core.conversation.workspace;
  return workspace.source || workspace.folders[0]!.path;
}

export function activeRootPath<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): string {
  return activeRoot(context.core.conversation.workspace).path;
}
