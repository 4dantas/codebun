import type { ManagedMcp } from "../../domain/mcp-registry";
import { isPortableMcpReference } from "./environment-references";
import { mcpSecretAccount, secretStore } from "./secret-store";

const SECRET_FIELDS = ["env", "headers"] as const;
const OAUTH_SECRET_KEYS = ["clientId", "clientSecret", "accessToken", "refreshToken", "expiresAt"] as const;

export function hasLiteralSecrets(server: ManagedMcp): boolean {
  return SECRET_FIELDS.some((field) => Object.values(server[field] ?? {}).some(
    (entry) => entry !== "" && !isPortableMcpReference(entry),
  ));
}

export async function storeMcpSecrets(server: ManagedMcp, previous?: ManagedMcp): Promise<ManagedMcp> {
  const storedServer = { ...server };
  const secrets: NonNullable<ManagedMcp["secrets"]> = {};
  for (const field of SECRET_FIELDS) {
    if (!server[field]) continue;
    const entries: Array<[string, string]> = [];
    const storedKeys: string[] = [];
    for (const [key, entry] of Object.entries(server[field])) {
      const isLiteral = entry !== "" && !isPortableMcpReference(entry);
      const shouldKeep = entry === "" && (
        previous?.secrets?.[field]?.includes(key) || server.secrets?.[field]?.includes(key)
      );
      if (isLiteral) await secretStore().write(mcpSecretAccount(server.name, field, key), entry);
      if (isLiteral || shouldKeep) storedKeys.push(key);
      entries.push([key, isLiteral ? "" : entry]);
    }
    storedServer[field] = Object.fromEntries(entries);
    if (storedKeys.length) secrets[field] = storedKeys;
  }
  delete storedServer.secrets;
  if (Object.keys(secrets).length) storedServer.secrets = secrets;
  return storedServer;
}

export async function storeMcpOAuthSecret(server: ManagedMcp, clientSecret?: string | null): Promise<ManagedMcp> {
  if (!server.oauth) return server;
  const account = mcpSecretAccount(server.name, "oauth", "clientSecret");
  const store = secretStore();
  if (clientSecret === null) {
    await store.remove(account);
    return { ...server, oauth: { ...server.oauth, hasClientSecret: false } };
  }
  if (typeof clientSecret === "string" && clientSecret.length) {
    await store.write(account, clientSecret);
    return { ...server, oauth: { ...server.oauth, hasClientSecret: true } };
  }
  const isStored = !!await store.read(account);
  const isRegisteredBySignIn = !server.oauth.hasClientSecret &&
    !!await store.read(mcpSecretAccount(server.name, "oauth", "clientId"));
  return { ...server, oauth: { ...server.oauth, hasClientSecret: isStored && !isRegisteredBySignIn } };
}

export async function removeUnusedMcpSecrets(previous: ManagedMcp, current?: ManagedMcp) {
  const store = secretStore();
  for (const field of SECRET_FIELDS) {
    for (const key of previous.secrets?.[field] ?? []) {
      if (!current?.secrets?.[field]?.includes(key)) {
        await store.remove(mcpSecretAccount(previous.name, field, key));
      }
    }
  }
  if (!current || (previous.oauth && !current.oauth)) {
    for (const key of OAUTH_SECRET_KEYS) {
      await store.remove(mcpSecretAccount(previous.name, "oauth", key));
    }
  }
}
