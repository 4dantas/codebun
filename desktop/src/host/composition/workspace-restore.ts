import { MACHINE_WORKSPACE_SOURCE } from "../../../../src/domain/workspace-scope";
import { repositoryOf } from "../../../../src/adapters/workspace/load";
import type { HostOptions } from "../ports/host-ports";
import { WorkspaceOpenError } from "../sessions/session-swap";

interface WorkspaceRestorePorts {
  readonly options: HostOptions;
  isStopping(): boolean;
  report(operation: string, error: unknown): void;
  openWorkspace(path: string, resume: "last" | "new" | (string & {}), target: { focus?: string }): Promise<void>;
  open(path: string, resume: "last" | "new"): Promise<void>;
}

async function chooseWorkspaceToReopen(
  { workspace, launchDirectory, welcome }: HostOptions,
  lastWorkspace: string | undefined,
) {
  if (welcome) return {};
  const launchedPath = workspace || launchDirectory;
  if (!launchedPath) return { workspaceToReopen: lastWorkspace };
  const workspaceToReopen =
    workspace ??
    (await repositoryOf(launchedPath).catch(() => undefined)) ??
    lastWorkspace;
  return { launchedPath, workspaceToReopen };
}

export async function restoreWorkspace(ports: WorkspaceRestorePorts, lastWorkspace: string | undefined) {
  const { options } = ports;
  const { launchedPath, workspaceToReopen } = await chooseWorkspaceToReopen(options, lastWorkspace);
  try {
    if (workspaceToReopen)
      await ports.openWorkspace(workspaceToReopen, options.resume ?? "last", { focus: launchedPath });
    else await ports.open(MACHINE_WORKSPACE_SOURCE, options.welcome ? "new" : "last");
  } catch (error) {
    const wasRemembered = workspaceToReopen === lastWorkspace && !options.workspace;
    if (
      !workspaceToReopen ||
      ports.isStopping() ||
      (!wasRemembered && !(error instanceof WorkspaceOpenError))
    )
      throw error;
    ports.report("open remembered workspace", error);
    await ports.open(MACHINE_WORKSPACE_SOURCE, "new");
  }
}
