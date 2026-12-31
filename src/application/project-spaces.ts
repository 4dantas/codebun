import type { Preferences } from "../ports/persistence";
import type { ProjectSpace } from "../domain/project-space";

export type { ProjectSpace };

export const spacesKey = "desktop:project-spaces";
export const defaultSpaceId = "default";
export const allProjectsId = "all";
const defaultSpace = { id: defaultSpaceId, name: "", icon: "Layers", color: "accent" };

export type SpaceReader = Pick<Preferences, "preference">;

export interface SpaceCatalog {
  spaces: ProjectSpace[];
  membership: Record<string, string>;
}

export function readSpaces(store: SpaceReader, strict = false): SpaceCatalog {
  const saved = store.preference(spacesKey);
  if (saved) {
    try {
      const catalog: SpaceCatalog = JSON.parse(saved);
      if (isSpaceCatalog(catalog) && (!strict || hasValidMembership(catalog))) return catalog;
    } catch {}
  }
  if (strict && saved !== undefined) throw new Error("Invalid project space membership");
  return { spaces: [{ ...defaultSpace }], membership: {} };
}

function isSpaceCatalog(catalog: SpaceCatalog) {
  if (!Array.isArray(catalog.spaces) || !catalog.spaces.every(isSpace)) return false;
  return catalog.spaces.some((space) => space.id === defaultSpaceId) &&
    !!catalog.membership && typeof catalog.membership === "object";
}

function hasValidMembership({ spaces, membership }: SpaceCatalog) {
  return !Array.isArray(membership) && Object.values(membership).every(
    (assigned) => spaces.some((space) => space.id === assigned),
  );
}

function isSpace(space: ProjectSpace) {
  return typeof space?.id === "string" && typeof space.name === "string" &&
    typeof space.color === "string" && typeof space.icon === "string";
}

export function projectSpace(catalog: SpaceCatalog, workspaceId: string) {
  const assigned = catalog.membership[workspaceId];
  return assigned && catalog.spaces.some((space) => space.id === assigned) ? assigned : defaultSpaceId;
}

export function assignProject(catalog: SpaceCatalog, workspaceId: string, spaceId: string) {
  if (spaceId === defaultSpaceId) delete catalog.membership[workspaceId];
  else catalog.membership[workspaceId] = spaceId;
}
