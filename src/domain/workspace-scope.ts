import type { Workspace } from "./types";

export const MACHINE_WORKSPACE_ID = "machine";
export const MACHINE_WORKSPACE_SOURCE = "codebun:machine";

export function getWorkspaceScopeId(workspace: Pick<Workspace, "id" | "activeRootId">) {
  return workspace.id === MACHINE_WORKSPACE_ID ? workspace.activeRootId : workspace.id;
}
