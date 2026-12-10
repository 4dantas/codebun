import { inventory } from "../adapters/workspace/extensions";
import { findWorkspaces } from "../adapters/workspace/load";
import type { Coordinator } from "../application/coordinator";
import { command as dispatchCommand, type CommandInterface } from "../presentation/commands/commands";

const workspaceDiscovery = { inventory, findWorkspaces };

export function runLocalCommand(
  core: Coordinator,
  line: string,
  interfaceActions: Omit<CommandInterface, "workspaceDiscovery">,
): Promise<void> {
  return dispatchCommand(core, line, { ...interfaceActions, workspaceDiscovery });
}
