import { randomUUID } from "node:crypto";
import type { run } from "../../../../src/adapters/process/process";

const SERVICE = "codebun.isolated-execution";
const SECRET_TIMEOUT_MS = 30_000;

export function credentialVault(service = SERVICE) {
  return {
    read: (name: string) => Bun.secrets.get({ service, name }),
    write: (name: string, apiKey: string) =>
      Bun.secrets.set({
        service,
        name,
        value: apiKey,
        persist: "local",
      }),
    remove: (name: string) => Bun.secrets.delete({ service, name }),
  };
}

export const executorVault = credentialVault();

export async function stageJobCredential(
  reference: string,
  execute: typeof run,
  signal: AbortSignal,
  vault: Pick<typeof executorVault, "read"> = executorVault,
) {
  signal.throwIfAborted();
  const apiKey = await vault.read(reference);
  if (!apiKey) throw new Error("Missing isolated agent key");
  signal.throwIfAborted();
  const name = `codebun-managed-job-${randomUUID()}`;
  const remove = async () => {
    const removal = await execute(["podman", "secret", "rm", name], {
      timeoutMs: SECRET_TIMEOUT_MS,
    });
    if (removal.code !== 0 || removal.timedOut)
      throw new Error("Could not remove temporary Podman secret");
  };
  try {
    const created = await execute(["podman", "secret", "create", name, "-"], {
      input: apiKey,
      timeoutMs: SECRET_TIMEOUT_MS,
      signal,
    });
    if (created.code !== 0 || created.timedOut)
      throw new Error("Could not stage Podman secret");
    signal.throwIfAborted();
    return { name, remove };
  } catch (failure) {
    await remove().catch(() => undefined);
    throw failure;
  }
}
