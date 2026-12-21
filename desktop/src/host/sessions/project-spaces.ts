import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import type { Preferences } from "../../../../src/ports/persistence";
import { allProjectsId, projectSpace, readSpaces, type SpaceCatalog, type SpaceReader } from "../../../../src/application/project-spaces";
export * from "../../../../src/application/project-spaces";
import type { DesktopSession } from "../ports/session-port";

export const isOpenableProject = (project: { missing?: boolean; archived: boolean }) =>
  !project.missing && !project.archived;

const lastSessionKey = (spaceId: string) => `desktop:space-session:${spaceId}`;
const showAllProjectsKey = "desktop:show-all-projects";

export class WindowSpaces {
  private isShowingAll = false;
  private readonly sessions = new Map<string, string>();
  private browsed?: { spaceId: string; fromWorkspaceId: string };

  restoreSelection(store: SpaceReader) {
    this.isShowingAll = store.preference(showAllProjectsKey) === "1";
  }

  selectSpace(store: Preferences, spaceId: string) {
    const isShowingAll = spaceId === allProjectsId;
    if (isShowingAll) store.setPreference(showAllProjectsKey, "1");
    else store.deletePreference(showAllProjectsKey);
    this.isShowingAll = isShowingAll;
    this.stopBrowsing();
  }

  selectedId(catalog: SpaceCatalog, workspaceId: string) {
    if (this.isShowingAll) return allProjectsId;
    const browsed = this.browsed;
    if (browsed?.fromWorkspaceId === workspaceId && catalog.spaces.some((space) => space.id === browsed.spaceId))
      return browsed.spaceId;
    return projectSpace(catalog, workspaceId);
  }

  browse(spaceId: string, fromWorkspaceId: string) {
    this.browsed = { spaceId, fromWorkspaceId };
  }

  private stopBrowsing() {
    this.browsed = undefined;
  }

  remember(core: DesktopSession) {
    const { store, conversation } = core;
    const spaceId = conversation.workspace.id === MACHINE_WORKSPACE_ID
      ? MACHINE_WORKSPACE_ID
      : projectSpace(readSpaces(store), conversation.workspace.id);
    this.stopBrowsing();
    this.sessions.set(spaceId, conversation.id);
    store.setPreference(lastSessionKey(spaceId), conversation.id);
  }

  forget(store: Preferences, spaceId: string) {
    this.sessions.delete(spaceId);
    store.deletePreference(lastSessionKey(spaceId));
  }

  lastSession(store: SpaceReader, spaceId: string) {
    return this.sessions.get(spaceId) ?? store.preference(lastSessionKey(spaceId));
  }
}
