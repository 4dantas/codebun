import type {
  Conversation,
  EngineAdapter,
  EngineId,
  PortableMcp,
  SessionOptions,
  Workspace,
} from "../domain/types";

export interface SessionContextReaders {
  activeManagedMcps(cwd: string): Promise<Record<string, PortableMcp>>;
  activeManagedSkills(): Promise<readonly { name: string; description?: string }[]>;
  inheritedInstructions(engine: EngineId, origin: string, cwd: string): Promise<string>;
  loadMcpSources(
    paths: string[],
    workspace: Workspace,
    executionRoot: string,
    originRoot?: string,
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
