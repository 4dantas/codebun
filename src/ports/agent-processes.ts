import { AsyncLocalStorage } from "node:async_hooks";

const KILL_SIGNAL = "SIGKILL";
const FIRST_FORBIDDEN_PID = 1;

const actorOfCurrentWork = new AsyncLocalStorage<string>();
const actorByRootPid = new Map<number, string>();

export function runAsActor<Result>(actorId: string, work: () => Result): Result {
  return actorOfCurrentWork.run(actorId, work);
}

interface TrackableProcess {
  readonly pid?: number;
  once(event: "exit", listener: () => void): unknown;
}

export function trackAgentProcess(child: TrackableProcess) {
  const actorId = actorOfCurrentWork.getStore();
  const rootPid = child.pid;
  if (actorId === undefined || rootPid === undefined) return;
  actorByRootPid.set(rootPid, actorId);
  child.once("exit", () => actorByRootPid.delete(rootPid));
}

export function runningAgentProcesses() {
  return [...actorByRootPid].map(([rootPid, actorId]) => ({ rootPid, actorId }));
}

export function killAgentProcessesOf(actorId: string) {
  for (const [rootPid, owner] of actorByRootPid) {
    if (owner !== actorId || rootPid <= FIRST_FORBIDDEN_PID || rootPid === process.pid) continue;
    for (const target of [-rootPid, rootPid]) {
      try {
        process.kill(target, KILL_SIGNAL);
        break;
      } catch {}
    }
  }
}
