import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stateDirectory } from "../../../../src/adapters/storage/state-directory";
import type { Workspace } from "../../../../src/domain/types";
import { MACHINE_WORKSPACE_ID, MACHINE_WORKSPACE_SOURCE } from "../../../../src/domain/workspace-scope";
import { t } from "../../../../src/i18n/core";

export function machineWorkspace(statePath?: string, rootId: string = randomUUID()): Workspace {
  if (!/^[a-f0-9-]{36}$/.test(rootId)) throw new Error(t("core.folderUnavailable"));
  const directory = statePath ? dirname(statePath) : stateDirectory();
  const path = resolve(directory, "sessions", rootId);
  const name = t("host.sessions");
  return {
    id: MACHINE_WORKSPACE_ID,
    source: MACHINE_WORKSPACE_SOURCE,
    name,
    activeRootId: rootId,
    folders: [{ id: rootId, name, path, available: true }],
  };
}

export async function ensureMachineDirectory(workspace: Workspace) {
  const path = workspace.folders[0]!.path;
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await lstat(parent)).isDirectory()) throw new Error(t("core.folderUnavailable"));
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error(t("core.folderUnavailable"));
}

export function terminalScope(workspace: Workspace) {
  return workspace.id === MACHINE_WORKSPACE_ID ? workspace.activeRootId : workspace.id;
}
