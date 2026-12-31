import { githubCommands } from "./github-commands";
import { machineCommands } from "./machine-commands";
import { machineAgentCommands } from "./machine-agent-commands";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { bindWhiteboardService } from "../../features/registry.host";
import { spaceCommands } from "./space-commands";
import { sidebarProjectCommands } from "../sessions/host-projects";
import {
  chatCommands,
  taskCommands,
  voiceCommands,
} from "./host-chat-commands";
import {
  agentSettingCommands,
  engineCommands,
  agentToolCommands,
  registryCommands,
} from "./host-agent-commands";
import { agentRegistryCommands } from "./agent-registry-commands";
import {
  extensionCommands,
  featureAndThemeCommands,
} from "./host-extension-commands";
import {
  checkpointCommands,
  sessionCommands,
  workspaceCommands,
  projectCommandHandlers,
} from "./host-workspace-commands";
import {
  lifecycleCommands,
  terminalCommands,
  windowCommands,
} from "./host-window-commands";

import { secretCommands } from "./secret-commands";

export type {
  HostCommandsContext,
  LocalCommands,
} from "../ports/host-command-context";

export { requireEngine, isExternalUrl } from "./host-command-validation";

export function hostCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  whiteboard: ReturnType<typeof bindWhiteboardService>["commands"],
): Handlers {
  return {
    ...extensionCommands(context),
    ...lifecycleCommands(context),
    ...chatCommands(context),
    ...context.localCommands,
    ...agentSettingCommands(context),
    ...machineCommands(context),
    ...machineAgentCommands(context),
    ...taskCommands(context),
    ...engineCommands(context),
    ...agentToolCommands(context),
    ...checkpointCommands(context),
    ...featureAndThemeCommands(context),
    ...sessionCommands(context),
    ...workspaceCommands(context),
    ...sidebarProjectCommands(context),
    ...spaceCommands(context),
    ...secretCommands(context),
    ...githubCommands(context),
    ...context.workspaceFiles.handlers,
    ...voiceCommands(context),
    ...whiteboard,
    ...projectCommandHandlers(context),
    ...terminalCommands(context),
    ...windowCommands(context),
    ...registryCommands(context),
    ...agentRegistryCommands(context),
  };
}
