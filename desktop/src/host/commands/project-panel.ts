import type {
  ProjectCommandStatus,
  ProjectPanel,
} from "../../../../src/ports/project-panel";
import type { TerminalInfo } from "../../contracts/protocol";
import type { ProjectCommand } from "../../contracts/projects";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { DesktopSession } from "../ports/session-port";
import { terminalScope } from "../sessions/machine-workspace";
import { projectCommandHandlers } from "./host-workspace-commands";

function commandStatus(
  command: ProjectCommand,
  path: string,
  terminals: TerminalInfo[],
): ProjectCommandStatus {
  const { id, name, source, description, pid } = command;
  if (pid !== undefined)
    return { id, name, source, description, pid, running: true };
  const terminal = terminals.findLast(
    (entry) => entry.cwd === path && entry.commandId === id,
  );
  const exitCode = terminal?.commandExitCode ?? terminal?.exitCode;
  return {
    id,
    name,
    source,
    description,
    running: !!terminal && exitCode === undefined,
    terminalId: terminal?.id,
    exitCode,
  };
}

export function createProjectPanel(
  core: DesktopSession,
  services: Pick<
    HostCommandsContext<DesktopSession>,
    "locale" | "terminals" | "containers"
  >,
): ProjectPanel {
  const handlers = projectCommandHandlers({
    core,
    get locale() {
      return services.locale;
    },
    terminals: services.terminals,
    containers: services.containers,
  });
  return {
    async listCommands() {
      const projects = await handlers.projectCommands();
      const terminals = services.terminals.list(
        terminalScope(core.conversation.workspace),
      );
      return projects.map((project) => ({
        ...project,
        commands: project.commands.map((command) =>
          commandStatus(command, project.path, terminals),
        ),
      }));
    },
    runCommand: (rootId, id) => handlers.projectCommandRun({ rootId, id }),
    listContainers: handlers.containers,
    startContainer: (container) =>
      handlers.containerAction({ ...container, action: "start" }),
  };
}
