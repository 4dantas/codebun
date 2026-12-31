import type { McpWarning } from "../domain/mcp-registry";
import type {
  BridgeConfig,
  CodebunInvocation,
  Conversation,
  EngineAdapter,
  EngineId,
  PortableMcp,
  SessionOptions,
  Workspace,
} from "../domain/types";

export interface ManagedMcpOptions {
  onWarning?: (warning: McpWarning) => void;
  projectPath?: string;
  codebun?: CodebunInvocation;
  session?: { actor: PrivateServerOwner; bridge: BridgeConfig };
}

export interface McpSourceOptions {
  originRoot?: string;
  onWarning?: (warning: McpWarning) => void;
}

export interface PrivateServerOwner {
  readonly id: string;
  readonly stopRequested?: boolean;
}

export interface SessionContextReaders {
  activeManagedMcps(
    cwd: string,
    managedMcpOptions?: ManagedMcpOptions,
  ): Promise<Record<string, PortableMcp>>;
  activeManagedSkills(projectPath?: string): Promise<readonly { name: string; description?: string }[]>;
  inheritedInstructions(engine: EngineId, origin: string, cwd: string): Promise<string>;
  loadMcpSources(
    paths: string[],
    workspace: Workspace,
    executionRoot: string,
    mcpSourceOptions?: McpSourceOptions,
  ): Promise<Record<string, PortableMcp>>;
  memoryContext(
    context: { store: { path: string }; conversation: Conversation },
    rootId: string,
  ): string;
}

export type ProposeMemory = (
  adapter: EngineAdapter,
  options: Omit<SessionOptions, "mode" | "readOnly" | "instructions">,
  prompt: string,
  signal?: AbortSignal,
) => Promise<string>;
