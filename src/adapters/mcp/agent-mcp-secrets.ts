import { randomUUID } from "node:crypto";
import type { Actor, Coordinator } from "../../application/coordinator";
import { t } from "../../i18n/core";
import { secretStore } from "./secret-store";

const SECRET_REFERENCE_PREFIX = "secret-ref:";
const SECRET_REFERENCE_TTL_MS = 30 * 60_000;

interface SecretReference {
  coordinator: Coordinator;
  owner: Actor;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
  isConsumed?: boolean;
}

const references = new Map<string, SecretReference>();
let pendingRegistryWrite = Promise.resolve();

export function serializeAgentMcpWrite<Output>(write: () => Promise<Output>): Promise<Output> {
  const pending = pendingRegistryWrite.then(write);
  pendingRegistryWrite = pending.then(() => {}, () => {});
  return pending;
}

function requestAccount(reference: string): string {
  return `request/${reference.slice(SECRET_REFERENCE_PREFIX.length)}`;
}

async function deleteReference(reference: string) {
  await secretStore().remove(requestAccount(reference)).catch(() => {
    throw new Error(t("mcp.secretStorageFailed"));
  });
  clearTimeout(references.get(reference)?.expiry);
  references.delete(reference);
}

export async function requestMcpSecret(
  core: Coordinator,
  actorId: string,
  request: { label: string; purpose?: string },
) {
  const owner = core.requireActor(actorId);
  const secret = await core.requestSecret(actorId, request);
  return serializeAgentMcpWrite(async () => {
    if (core.closing) throw new Error(t("mcp.secretCancelled"));
    const reference = SECRET_REFERENCE_PREFIX + randomUUID();
    await secretStore().write(requestAccount(reference), secret).catch(() => {
      throw new Error(t("mcp.secretStorageFailed"));
    });
    const expiry = setTimeout(() => {
      void serializeAgentMcpWrite(() => deleteReference(reference)).catch(() => {});
    }, SECRET_REFERENCE_TTL_MS).unref();
    references.set(reference, { coordinator: core, owner, expiresAt: Date.now() + SECRET_REFERENCE_TTL_MS, expiry });
    return { reference };
  });
}

export function clearMcpSecretReferences(core: Coordinator) {
  return serializeAgentMcpWrite(async () => {
    for (const [reference, issued] of references) {
      if (issued.coordinator === core) await deleteReference(reference).catch(() => {});
    }
  });
}

async function readReference(owner: Actor, reference: string) {
  const issued = references.get(reference);
  if (!issued || issued.owner !== owner || issued.isConsumed)
    throw new Error(t("mcp.secretReferenceInvalid"));
  if (issued.expiresAt <= Date.now()) {
    await deleteReference(reference);
    throw new Error(t("mcp.secretReferenceInvalid"));
  }
  const secret = await secretStore().read(requestAccount(reference)).catch(() => {
    throw new Error(t("mcp.secretStorageFailed"));
  });
  if (secret === undefined) throw new Error(t("mcp.secretReferenceInvalid"));
  return { issued, secret };
}

async function resolveMcpSecretReferences(owner: Actor, credentials: Record<string, string>) {
  const issuedReferences = new Map<string, SecretReference>();
  const resolvedCredentials: [string, string][] = [];
  for (const [key, credential] of Object.entries(credentials)) {
    if (!credential.startsWith(SECRET_REFERENCE_PREFIX)) {
      resolvedCredentials.push([key, credential]);
      continue;
    }
    if (issuedReferences.has(credential)) throw new Error(t("mcp.secretReferenceInvalid"));
    const { issued, secret } = await readReference(owner, credential);
    issuedReferences.set(credential, issued);
    resolvedCredentials.push([key, secret]);
  }
  return { credentials: Object.fromEntries(resolvedCredentials), issuedReferences };
}

export async function saveWithMcpSecretReferences<Server>(
  owner: Actor,
  credentials: Record<string, string> | undefined,
  save: (credentials?: Record<string, string>) => Promise<Server>,
): Promise<Server> {
  if (!credentials) return save();
  const resolved = await resolveMcpSecretReferences(owner, credentials);
  for (const issued of resolved.issuedReferences.values()) issued.isConsumed = true;
  const saved = await save(resolved.credentials).catch((error) => {
    for (const issued of resolved.issuedReferences.values()) issued.isConsumed = false;
    throw error;
  });
  for (const reference of resolved.issuedReferences.keys()) await deleteReference(reference).catch(() => {});
  return saved;
}
