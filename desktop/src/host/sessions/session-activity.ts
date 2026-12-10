import type { DesktopSession } from "../ports/session-port";
import type { ControlServer } from "../../../../src/adapters/mcp/control";
import type { AgentConnections } from "../../../../src/application/agent-connections";

export const activeTaskStates = [
  "queued",
  "starting",
  "running",
  "waiting",
  "cancelling",
];
export const activeMainStates = [
  "starting",
  "running",
  "waiting",
  "cancelling",
];

export const activeWork = (core: DesktopSession) =>
  !!core.main.busy ||
  activeMainStates.includes(core.main.state) ||
  core.permissions.length > 0 ||
  core.nativeAgents.some((agent) => agent.state === "running") ||
  (core.queuedMessages.length > 0 && !core.queuePaused) ||
  core.taskList.active.size > 0;

export const working = (core: DesktopSession) =>
  core.switching || activeWork(core);

export interface Parked<Session extends DesktopSession> {
  core: Session;
  control: ControlServer;
  plugins: AgentConnections;
  source: string;
  onSessionChange: () => void;
  disposalTimer?: ReturnType<typeof setTimeout>;
  wasWaitingForPermission: boolean;
}
