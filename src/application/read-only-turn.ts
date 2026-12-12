import type { EngineAdapter } from "../domain/types";

export interface ReadOnlySession {
  actorId: string;
  rootPath: string;
  model?: string;
  effort?: string;
  instructions: string;
  canReadWorkspace?: boolean;
}

export async function readOnlyTurn(
  adapter: EngineAdapter,
  {
    actorId,
    rootPath,
    model,
    effort,
    instructions,
    canReadWorkspace,
  }: ReadOnlySession,
  prompt: string,
  timeoutMs: number,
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      await Promise.race([
        session.turn(prompt),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Reading timed out")),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ])
    ).text;
  } finally {
    clearTimeout(timer);
    await session.close().catch(() => {});
  }
}
