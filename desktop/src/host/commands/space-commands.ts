import { githubPreferenceKey } from "../../../../src/application/github-accounts";
import { canonical } from "../../../../src/adapters/workspace/load";
import { textIn } from "../../../../src/i18n/core";
import type { ProjectSpace } from "../../contracts/protocol";
import { spaceThemeKey } from "../../contracts/themes";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import { projectIdsByPath, projectSummaries, recentPaths } from "../sessions/host-projects";
import {
  allProjectsId, assignProject, defaultSpaceId, isOpenableProject, projectSpace, readSpaces, spacesKey, type SpaceCatalog,
} from "../sessions/project-spaces";

const maxSpaceName = 48;
const icons = ["Layers", "FolderTree", "AppWindow", "Code2", "Star", "Folder"];
const colors = ["accent", "blue", "green", "orange", "teal", "red"];

function spaceProjects<Session extends DesktopSession>(context: HostCommandsContext<Session>, catalog: SpaceCatalog, spaceId: string) {
  return projectSummaries(context.core.store, undefined)
    .filter((project) => projectSpace(catalog, project.workspaceId) === spaceId);
}

function spaceDestination<Session extends DesktopSession>(context: HostCommandsContext<Session>, catalog: SpaceCatalog, spaceId: string) {
  const { store } = context.core;
  const projects = spaceProjects(context, catalog, spaceId).filter(isOpenableProject);
  const sessionId = context.spaces.lastSession(store, spaceId);
  const session = sessionId && store.conversation(sessionId);
  if (session) {
    const project = projects.find((project) => project.workspaceId === session.workspace.id);
    if (project && context.sessionList(project.workspaceId).some((row) =>
      row.id === session.id && !row.archived && !row.heldElsewhere && !row.snoozed))
      return { path: project.path, resume: session.id };
  }
  const recent = recentPaths(store).find((path) => projects.some((project) => project.path === path));
  const path = recent ?? projects[0]?.path;
  return path ? { path, resume: "last" } : undefined;
}

function spaceOperations<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  const unavailable = () => new Error(textIn(context.locale, "host.spaceUnavailable"));
  function requireSpace(catalog: SpaceCatalog, spaceId: string) {
    const space = catalog.spaces.find((candidate) => candidate.id === spaceId);
    if (!space) throw unavailable();
    return space;
  }

  function updateSpaces(change: (catalog: SpaceCatalog) => void) {
    const { store } = context.core;
    store.writeSessionChanges(() => {
      const catalog = readSpaces(store);
      change(catalog);
      store.setPreference(spacesKey, JSON.stringify(catalog));
    });
    context.schedule();
  }

  return { updateSpaces, requireSpace, unavailable };
}

function spaceNavigation<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  const { requireSpace, unavailable, updateSpaces } = spaceOperations(context);

  async function addFirstProject(spaceId: string) {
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

  function moveProject(path: string, spaceId: string) {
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

  return {
    projectMoveToSpace: ({ path, spaceId }) => moveProject(path, spaceId),
    spaceSelect: async ({ id, newWindow }) => {
      if (id === allProjectsId) {
        context.spaces.selectSpace(context.core.store, id);
        context.schedule();
        return;
      }
      const catalog = readSpaces(context.core.store);
      requireSpace(catalog, id);
      const destination = spaceDestination(context, catalog, id);
      if (newWindow) {
        if (!destination) throw new Error(textIn(context.locale, "host.spaceEmpty"));
        const isOpenHere = [...context.liveSessions()].some((session) => session.conversation.id === destination.resume);
        return context.options.newWindow(destination.path, isOpenHere ? "last" : destination.resume);
      }
      const currentWorkspaceId = context.core.conversation.workspace.id;
      if (id === projectSpace(catalog, currentWorkspaceId)) {
        context.spaces.selectSpace(context.core.store, id);
        context.schedule();
        return;
      }
      if (!destination && spaceProjects(context, catalog, id).length) {
        context.spaces.selectSpace(context.core.store, id);
        context.spaces.browse(id, currentWorkspaceId);
        context.schedule();
        return;
      }
      if (!destination) return addFirstProject(id);
      return context.openWorkspace(destination.path, destination.resume, { spaceId: id });
    },
  } satisfies Partial<Handlers>;
}

export function spaceCommands<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  const { requireSpace, unavailable, updateSpaces } = spaceOperations(context);

  function saveSpace(input: Omit<ProjectSpace, "id"> & { id?: string }) {
    const typedName = input.name.trim();
    const isDefaultLabel = input.id === defaultSpaceId && typedName === textIn(context.locale, "host.defaultSpace");
    const name = isDefaultLabel ? "" : typedName;
    if (!typedName || [...name].length > maxSpaceName || /[\x00-\x1f]/.test(name) ||
        !icons.includes(input.icon) || !colors.includes(input.color))
      throw new Error(textIn(context.locale, "host.spaceInvalid"));
    const id = input.id ?? crypto.randomUUID();
    updateSpaces((catalog) => {
      const fallback = textIn(context.locale, "host.defaultSpace");
      const normalized = (name || fallback).toLowerCase();
      if (normalized === textIn(context.locale, "host.allProjects").toLowerCase() ||
          catalog.spaces.some((space) => space.id !== id && (space.name || fallback).toLowerCase() === normalized))
        throw new Error(textIn(context.locale, "host.spaceDuplicate"));
      const space = { id, name, icon: input.icon, color: input.color };
      if (input.id === undefined) catalog.spaces.push(space);
      else Object.assign(requireSpace(catalog, id), space);
    });
    return id;
  }

  return {
    ...spaceNavigation(context),
    spaceSave: saveSpace,
    spaceDelete: ({ id }) => updateSpaces((catalog) => {
      if (id === defaultSpaceId) throw unavailable();
      requireSpace(catalog, id);
      context.spaces.forget(context.core.store, id);
      context.core.store.deletePreference(githubPreferenceKey({ spaceId: id }));
      context.core.store.deletePreference(`execution-settings:space:${id}`);
      context.core.store.deletePreference(spaceThemeKey(id));
      catalog.spaces = catalog.spaces.filter((space) => space.id !== id);
      for (const [workspaceId, spaceId] of Object.entries(catalog.membership))
        if (spaceId === id) assignProject(catalog, workspaceId, defaultSpaceId);
    }),
    spaceReorder: ({ id, direction }) => updateSpaces((catalog) => {
      const space = requireSpace(catalog, id);
      const index = catalog.spaces.indexOf(space);
      const target = index + (direction === "up" ? -1 : 1);
      if (catalog.spaces[target]) {
        catalog.spaces.splice(index, 1);
        catalog.spaces.splice(target, 0, space);
      }
    }),
  } satisfies Partial<Handlers>;
}
