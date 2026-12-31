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

const hasBusyMain = (core: DesktopSession) =>
  !!core.main.busy || activeMainStates.includes(core.main.state);

const hasPendingWork = (core: DesktopSession) =>
  core.nativeAgents.some((agent) => agent.state === "running") ||
  (core.queuedMessages.length > 0 && !core.queuePaused) ||
  core.taskList.active.size > 0;

export const activeWork = (core: DesktopSession) =>
  hasBusyMain(core) || core.permissions.length > 0 || hasPendingWork(core);

export const working = (core: DesktopSession) =>
  core.switching || activeWork(core);

export function readPrincipalFailure(store: DesktopSession["store"], conversationId: string) {
  const operation = store.operation(`principal:${conversationId}`);
  if (operation?.status === "settled-error") return "failed";
  if (operation?.status === "running") return "uncertain";
}

interface SessionActivity {
  work?: "active" | "inactive" | "leased";
  hasFinished?: boolean;
}

export function resolveSessionWorkState(
  store: DesktopSession["store"],
  conversationId: string,
  liveCore?: DesktopSession,
  { work = liveCore && activeWork(liveCore) ? "active" : "inactive", hasFinished }: SessionActivity = {},
): SessionState {
  if (work === "active") return liveCore?.permissions.length ? "waiting" : "running";
  const failure = readPrincipalFailure(store, conversationId);
  const hasFailed = failure === "failed" || (failure === "uncertain" && work !== "leased");
  if (hasFailed) return "failed";
  return hasFinished ? "finished" : "idle";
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
