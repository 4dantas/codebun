import { canonical } from "../../../../src/adapters/workspace/load";
import { textIn } from "../../../../src/i18n/core";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import { projectIdsByPath, projectSummaries, recentPaths } from "../sessions/host-projects";
import {
  allProjectsId,
  assignProject,
  isOpenableProject,
  projectSpace,
  readSpaces,
  type SpaceCatalog,
} from "../sessions/project-spaces";
import { spaceOperations } from "./space-catalog-commands";

export function spaceProjects<Session extends DesktopSession>(context: HostCommandsContext<Session>, catalog: SpaceCatalog, spaceId: string) {
  return projectSummaries(context.core.store, undefined)
    .filter((project) => projectSpace(catalog, project.workspaceId) === spaceId);
}

export function isResumable<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  workspaceId: string,
  sessionId: string,
) {
  return context.sessionList(workspaceId).some((row) => {
    const isUnavailable = row.archived || row.heldElsewhere || row.snoozed;
    return row.id === sessionId && !isUnavailable;
  });
}

export function spaceDestination<Session extends DesktopSession>(context: HostCommandsContext<Session>, catalog: SpaceCatalog, spaceId: string) {
  const { store } = context.core;
  const projects = spaceProjects(context, catalog, spaceId).filter(isOpenableProject);
  const sessionId = context.spaces.lastSession(store, spaceId);
  const session = sessionId && store.conversation(sessionId);
  if (session) {
    const project = projects.find((project) => project.workspaceId === session.workspace.id);
    if (project && isResumable(context, project.workspaceId, session.id))
      return { path: project.path, resume: session.id };
  }
  const recent = recentPaths(store).find((path) => projects.some((project) => project.path === path));
  const path = recent ?? projects[0]?.path;
  return path ? { path, resume: "last" } : undefined;
}

export function spaceNavigation<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  return {
    projectMoveToSpace: (input) => moveProject(context, input),
    spaceSelect: (input) => selectSpace(context, input),
  } satisfies Partial<Handlers>;
}

export async function addFirstProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  spaceId: string,
) {
  const { requireSpace } = spaceOperations(context);
  const path = await context.options.pickFolder();
  if (!path) return;
  const source = await canonical(path);
  const store = context.core.store;
  const catalog = readSpaces(store);
  requireSpace(catalog, spaceId);
  const existing = projectIdsByPath(store).get(source);
  if (existing && projectSpace(catalog, existing) !== spaceId)
    throw new Error(textIn(context.locale, "host.spaceExisting"));
  await context.openWorkspace(source, "last", { focus: source, spaceId });
}

export function moveProject<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  { path, spaceId }: Parameters<Handlers["projectMoveToSpace"]>[0],
) {
  const { requireSpace, unavailable, updateSpaces } = spaceOperations(context);
  updateSpaces((catalog) => {
    requireSpace(catalog, spaceId);
    const workspaceId = projectIdsByPath(context.core.store).get(path);
    if (!workspaceId) throw unavailable();
    assignProject(catalog, workspaceId, spaceId);
  });
  if (context.currentWorkspaceSource() !== path) return;
  context.spaces.remember(context.core);
  context.core.followPermittedSameAgentEngine();
}

export function showSpace<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  id: string,
) {
  context.spaces.selectSpace(context.core.store, id);
  context.schedule();
}

export function openSpaceWindow<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  destination: ReturnType<typeof spaceDestination>,
) {
  if (!destination) throw new Error(textIn(context.locale, "host.spaceEmpty"));
  const isOpenHere = [...context.liveSessions()].some((session) => session.conversation.id === destination.resume);
  return context.options.newWindow(destination.path, isOpenHere ? "last" : destination.resume);
}

export async function selectSpace<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  { id, newWindow }: Parameters<Handlers["spaceSelect"]>[0],
) {
  if (id === allProjectsId) return showSpace(context, id);
  const catalog = readSpaces(context.core.store);
  spaceOperations(context).requireSpace(catalog, id);
  const destination = spaceDestination(context, catalog, id);
  if (newWindow) return openSpaceWindow(context, destination);
  const currentWorkspaceId = context.core.conversation.workspace.id;
  if (id === projectSpace(catalog, currentWorkspaceId))
    return showSpace(context, id);
  if (destination)
    return context.openWorkspace(destination.path, destination.resume, { spaceId: id });
  if (!spaceProjects(context, catalog, id).length)
    return addFirstProject(context, id);
  context.spaces.selectSpace(context.core.store, id);
  context.spaces.browse(id, currentWorkspaceId);
  context.schedule();
}
