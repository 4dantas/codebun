interface GroupLeader {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}

const runningGroupLeaders = new Set<number>();
process.on("exit", () => {
  for (const pid of runningGroupLeaders) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
});

export function killGroupOnExit(child: GroupLeader) {
  if (child.pid !== undefined && process.platform !== "win32")
    runningGroupLeaders.add(child.pid);
}

export function forgetGroupLeader(child: GroupLeader) {
  if (child.pid !== undefined) runningGroupLeaders.delete(child.pid);
}

export function signalProcessGroup(
  child: GroupLeader,
  signal: NodeJS.Signals | 0,
) {
  const pid = child.pid;
  if (pid === undefined) return false;
  try {
    if (process.platform === "win32") child.kill(signal || 0);
    else process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
    return false;
  }
}

export async function terminateProcessGroup(child: GroupLeader) {
  if (!signalProcessGroup(child, "SIGTERM")) return;
  for (let check = 0; check < 20 && signalProcessGroup(child, 0); check++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  signalProcessGroup(child, "SIGKILL");
}
