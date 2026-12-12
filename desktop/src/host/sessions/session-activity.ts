import type { SessionState } from "../../contracts/protocol";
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

export function readPrincipalFailure(store: DesktopSession["store"], conversationId: string) {
  const operation = store.operation(`principal:${conversationId}`);
  if (operation?.status === "settled-error") return "failed";
  if (operation?.status === "running") return "uncertain";
}

export function resolveSessionWorkState(
  store: DesktopSession["store"],
  conversationId: string,
  liveCore?: DesktopSession,
  work: "active" | "inactive" | "leased" = liveCore && activeWork(liveCore) ? "active" : "inactive",
): SessionState {
  if (work === "active") return liveCore?.permissions.length ? "waiting" : "running";
  const failure = readPrincipalFailure(store, conversationId);
  const hasFailed = failure === "failed" || (failure === "uncertain" && work !== "leased");
  return hasFailed ? "failed" : "idle";
}

export interface Parked<Session extends DesktopSession> {
  core: Session;
  control: ControlServer;
  plugins: AgentConnections;
  source: string;
  onSessionChange: () => void;
  disposalTimer?: ReturnType<typeof setTimeout>;
  wasWaitingForPermission: boolean;
}
