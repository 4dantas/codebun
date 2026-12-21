import type { McpSignIn } from "../domain/mcp-registry";
import type { EngineId, Workspace } from "../domain/types";

export interface WorkspaceDiscovery {
  inventory(workspace: Workspace, engine: EngineId, kind?: "mcp" | "skill" | "plugin"): Promise<readonly {
    kind: string;
    name: string;
    path: string;
    origin: string;
    status: string;
    signIn?: McpSignIn;
    isMcpActive?: boolean;
  }[]>;
}
