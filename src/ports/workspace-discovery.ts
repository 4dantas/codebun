import type { EngineId, Workspace } from "../domain/types";

export interface WorkspaceDiscovery {
  inventory(workspace: Workspace, engine: EngineId): Promise<readonly {
    kind: string;
    name: string;
    path: string;
    origin: string;
    status: string;
  }[]>;
  findWorkspaces(directory: string): Promise<string[]>;
}
