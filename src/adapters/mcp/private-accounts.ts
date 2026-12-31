import { createHash, randomUUID } from "node:crypto";
import type { ManagedMcp } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";

const SERVICE = "codebun.private-mcp";

function account(server: ManagedMcp, field: "env" | "headers", key: string) {
  const binding = [
    server.privateBinding,
    server.privateDirectory,
    server.name,
    server.scope,
    server.projectPath,
    server.transport,
    server.url,
    server.command,
    server.args,
    server.env,
    server.headers,
    field,
    key,
  ];
  return { service: SERVICE, name: createHash("sha256").update(JSON.stringify(binding)).digest("hex") };
}

export async function readPrivateCredential(server: ManagedMcp, field: "env" | "headers", key: string) {
  return Bun.secrets.get(account(server, field, key));
}

export async function deletePrivateCredentials(server: ManagedMcp) {
  for (const field of ["env", "headers"] as const) {
    for (const key of server.secrets?.[field] ?? [])
      await Bun.secrets.delete(account(server, field, key)).catch(() => {
        throw new Error(t("mcp.secretStorageFailed"));
      });
  }
}

export async function bindPrivateCredentials(server: ManagedMcp, credentials: Record<string, string>) {
  const field = server.transport === "http" ? "headers" : "env";
  const keys = Object.keys(credentials);
  const bound = {
    ...server,
    privateBinding: randomUUID(),
    secrets: { [field]: keys },
    [field]: Object.fromEntries(keys.map((key) => [key, ""])),
  };
  try {
    for (const [key, secret] of Object.entries(credentials))
      await Bun.secrets.set({ ...account(bound, field, key), value: secret, persist: "local" });
    return bound;
  } catch {
    await deletePrivateCredentials(bound).catch(() => {});
    throw new Error(t("mcp.secretStorageFailed"));
  }
}
