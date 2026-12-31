export function installDeadline(timeoutMs = 300_000) {
  const abort = new AbortController();
  const deadline = AbortSignal.timeout(timeoutMs);
  return {
    abort,
    deadline,
    signal: AbortSignal.any([abort.signal, deadline]),
  };
}

export type InstallDeadline = ReturnType<typeof installDeadline>;

export function interruptedInstall({ abort, deadline }: InstallDeadline) {
  if (abort.signal.aborted) return { code: "cancelled" as const };
  if (deadline.aborted)
    return { code: "network" as const, detail: "Installation timed out" };
}

export interface InstallHooks<Status> {
  succeeded: () => void;
  failed: (error: unknown) => void;
  settled: () => void;
  readStatus: () => Promise<Status>;
  announce: () => Promise<void>;
  released: () => void;
}

export function followInstall<Status>(
  download: Promise<void>,
  hooks: InstallHooks<Status>,
): Promise<Status> {
  return download
    .then(hooks.succeeded, hooks.failed)
    .finally(hooks.settled)
    .then(async () => {
      const status = await hooks.readStatus();
      await hooks.announce();
      return status;
    })
    .finally(hooks.released);
}
