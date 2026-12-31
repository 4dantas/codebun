import { deletePrivateCredentials } from "./private-accounts";
import { t } from "../../i18n/core";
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

type SecretField = (typeof SECRET_FIELDS)[number];

const PRIVATE_TARGET_KEYS = ["command", "url", "scope", "projectPath"] as const;

function isSamePrivateTarget(server: ManagedMcp, previous: ManagedMcp, field: SecretField) {
  return (
    PRIVATE_TARGET_KEYS.every((key) => server[key] === previous[key]) &&
    JSON.stringify(server.args) === JSON.stringify(previous.args) &&
    JSON.stringify(server[field]) === JSON.stringify(previous[field]) &&
    !server.oauth
  );
}

function keepPrivateBinding(server: ManagedMcp, previous?: ManagedMcp): ManagedMcp | undefined {
  if (!previous?.privateBinding) return;
  const field = previous.transport === "http" ? "headers" : "env";
  if (!previous.secrets?.[field]?.some((key) => server[field]?.[key] === "")) return;
  if (!isSamePrivateTarget(server, previous, field)) throw new Error(t("mcp.privateUnavailable"));
  const { privateBinding, privateDirectory, secrets } = previous;
  return { ...server, privateBinding, privateDirectory, secrets };
}

async function storeSecretField(server: ManagedMcp, field: SecretField, previous?: ManagedMcp) {
  const entries: Array<[string, string]> = [];
  const storedKeys: string[] = [];
  for (const [key, entry] of Object.entries(server[field]!)) {
    const isLiteral = entry !== "" && !isPortableMcpReference(entry);
    const shouldKeep = entry === "" && (
      previous?.secrets?.[field]?.includes(key) || server.secrets?.[field]?.includes(key)
    );
    if (isLiteral) await secretStore().write(mcpSecretAccount(server.name, field, key), entry);
    if (isLiteral || shouldKeep) storedKeys.push(key);
    entries.push([key, isLiteral ? "" : entry]);
  }
  return { fields: Object.fromEntries(entries), storedKeys };
}

export async function storeMcpSecrets(server: ManagedMcp, previous?: ManagedMcp): Promise<ManagedMcp> {
  const bound = keepPrivateBinding(server, previous);
  if (bound) return bound;
  const storedServer = { ...server };
  const secrets: NonNullable<ManagedMcp["secrets"]> = {};
  for (const field of SECRET_FIELDS) {
    if (!server[field]) continue;
    const { fields, storedKeys } = await storeSecretField(server, field, previous);
    storedServer[field] = fields;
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
  if (previous.privateBinding) {
    if (previous.privateBinding !== current?.privateBinding) await deletePrivateCredentials(previous);
    return;
  }
  const store = secretStore();
  for (const field of SECRET_FIELDS) {
    for (const key of previous.secrets?.[field] ?? []) {
      if (current?.privateBinding || !current?.secrets?.[field]?.includes(key)) {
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
