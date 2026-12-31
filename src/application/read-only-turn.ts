import type { EngineAdapter } from "../domain/types";

export interface ReadOnlySession {
  actorId: string;
  rootPath: string;
  model?: string;
  effort?: string;
  instructions: string;
  canReadWorkspace?: boolean;
  signal?: AbortSignal;
}

export async function readOnlyTurn(
  adapter: EngineAdapter,
  options: ReadOnlySession,
  prompt: string,
  timeoutMs: number,
) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const interruption = Promise.withResolvers<never>();
  const stop = () => interruption.reject(deadline.aborted ? new Error("Reading timed out") : signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const reading = readResponse(adapter, options, prompt, { signal, interrupted: interruption.promise });
    return await Promise.race([reading, interruption.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function readResponse(
  adapter: EngineAdapter,
  { actorId, rootPath, model, effort, instructions, canReadWorkspace }: ReadOnlySession,
  prompt: string,
  { signal, interrupted }: { signal: AbortSignal; interrupted: Promise<never> },
) {
  const session = await adapter.open(
    {
      actorId,
      cwd: rootPath,
      originCwd: rootPath,
      roots: [rootPath],
      mode: "plan",
      readOnly: true,
      canReadWorkspace,
      model,
      effort,
      instructions,
    },
    { emit() {}, ask: async () => ({ allow: false }) },
  );
  try {
    signal.throwIfAborted();
    const response = await Promise.race([session.turn(prompt), interrupted]);
    return response.status === "completed" ? response.text : "";
  } finally {
    await session.close().catch(() => {});
  }
}
