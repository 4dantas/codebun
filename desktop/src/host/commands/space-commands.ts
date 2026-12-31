import { githubPreferenceKey } from "../../../../src/application/github-accounts";
import { textIn } from "../../../../src/i18n/core";
import type { ProjectSpace } from "../../contracts/protocol";
import { spaceThemeKey } from "../../contracts/themes";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import { assignProject, defaultSpaceId, type SpaceCatalog } from "../sessions/project-spaces";
import { spaceOperations } from "./space-catalog-commands";
import { spaceNavigation } from "./space-navigation-commands";

const maxSpaceName = 48;
const icons = ["Layers", "FolderTree", "AppWindow", "Code2", "Star", "Folder"];
const colors = ["accent", "blue", "green", "orange", "teal", "red"];

function isValidSpaceName(name: string) {
  return [...name].length <= maxSpaceName && !/[\x00-\x1f]/.test(name);
}

function requireUniqueName<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  catalog: SpaceCatalog,
  { id, name }: { id: string; name: string },
) {
  const fallback = textIn(context.locale, "host.defaultSpace");
  const normalized = (name || fallback).toLowerCase();
  const isReserved = normalized === textIn(context.locale, "host.allProjects").toLowerCase();
  const isTaken = catalog.spaces.some(
    (space) => space.id !== id && (space.name || fallback).toLowerCase() === normalized,
  );
  if (isReserved || isTaken) throw new Error(textIn(context.locale, "host.spaceDuplicate"));
}

function saveSpace<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  input: Omit<ProjectSpace, "id"> & { id?: string },
) {
  const { updateSpaces } = spaceOperations(context);
  const typedName = input.name.trim();
  const isDefaultLabel = input.id === defaultSpaceId && typedName === textIn(context.locale, "host.defaultSpace");
  const name = isDefaultLabel ? "" : typedName;
  if (!typedName || !isValidSpaceName(name) || !icons.includes(input.icon) || !colors.includes(input.color))
    throw new Error(textIn(context.locale, "host.spaceInvalid"));
  const id = input.id ?? crypto.randomUUID();
  updateSpaces((catalog) => {
    requireUniqueName(context, catalog, { id, name });
    const space = { id, name, icon: input.icon, color: input.color };
    if (input.id === undefined) catalog.spaces.push(space);
    else Object.assign(spaceOperations(context).requireSpace(catalog, id), space);
  });
  return id;
}

export function spaceCommands<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  return {
    ...spaceNavigation(context),
    spaceSave: (input) => saveSpace(context, input),
    spaceDelete: ({ id }) => deleteSpace(context, id),
    spaceReorder: (input) => reorderSpace(context, input),
  } satisfies Partial<Handlers>;
}

function reorderSpace<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  { id, direction }: Parameters<Handlers["spaceReorder"]>[0],
) {
  const { requireSpace, updateSpaces } = spaceOperations(context);
  updateSpaces((catalog) => {
    const space = requireSpace(catalog, id);
    const index = catalog.spaces.indexOf(space);
    const target = index + (direction === "up" ? -1 : 1);
    if (catalog.spaces[target]) {
      catalog.spaces.splice(index, 1);
      catalog.spaces.splice(target, 0, space);
    }
  });
}

function deleteSpace<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  id: string,
) {
  const { requireSpace, unavailable, updateSpaces } = spaceOperations(context);
  updateSpaces((catalog) => {
    if (id === defaultSpaceId) throw unavailable();
    requireSpace(catalog, id);
    context.spaces.forget(context.core.store, id);
    context.core.store.deletePreference(githubPreferenceKey({ spaceId: id }));
    context.core.store.deletePreference(`execution-settings:space:${id}`);
    context.core.store.deletePreference(spaceThemeKey(id));
    catalog.spaces = catalog.spaces.filter((space) => space.id !== id);
    for (const [workspaceId, spaceId] of Object.entries(catalog.membership))
      if (spaceId === id) assignProject(catalog, workspaceId, defaultSpaceId);
  });
}
