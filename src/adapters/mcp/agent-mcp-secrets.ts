import { createRegistryWriteQueue } from "./registry-write-queue";
import { assertPrivateActor, validatePrivateValue } from "./private-approval";
import { randomUUID } from "node:crypto";
import type { Actor, Coordinator } from "../../application/coordinator";
import { t } from "../../i18n/core";

const SECRET_REFERENCE_PREFIX = "secret-ref:";
const SECRET_REFERENCE_TTL_MS = 30 * 60_000;

interface SecretReference {
  coordinator: Coordinator;
  owner: Actor;
  secret: string;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
  isConsumed?: boolean;
}

const references = new Map<string, SecretReference>();
export const serializeAgentMcpWrite = createRegistryWriteQueue();

function deleteReference(reference: string) {
  clearTimeout(references.get(reference)?.expiry);
  references.delete(reference);
}

export async function requestMcpSecret(
  core: Coordinator,
  actorId: string,
  request: { label: string; purpose?: string },
) {
  const owner = core.requireActor(actorId);
  assertPrivateActor(core, owner);
  const secret = validatePrivateValue(await core.requestSecret(actorId, request));
  assertPrivateActor(core, owner);
  const reference = SECRET_REFERENCE_PREFIX + randomUUID();
  const expiry = setTimeout(() => {
    deleteReference(reference);
  }, SECRET_REFERENCE_TTL_MS).unref();
  references.set(reference, {
    coordinator: core,
    owner,
    secret,
    expiresAt: Date.now() + SECRET_REFERENCE_TTL_MS,
    expiry,
  });
  return { reference };
}

export function clearMcpSecretReferences(core: Coordinator) {
  for (const [reference, issued] of references) {
    if (issued.coordinator === core) deleteReference(reference);
  }
}

function readReference(owner: Actor, reference: string) {
  const issued = references.get(reference);
  if (!issued || issued.owner !== owner || issued.isConsumed)
    throw new Error(t("mcp.secretReferenceInvalid"));
  if (issued.expiresAt <= Date.now()) {
    deleteReference(reference);
    throw new Error(t("mcp.secretReferenceInvalid"));
  }
  return issued;
}

function resolveMcpSecretReferences(owner: Actor, credentials: Record<string, string>) {
  const issuedReferences = new Map<string, SecretReference>();
  const resolvedCredentials: [string, string][] = [];
  for (const [key, credential] of Object.entries(credentials)) {
    if (!credential.startsWith(SECRET_REFERENCE_PREFIX)) {
      resolvedCredentials.push([key, credential]);
      continue;
    }
    if (issuedReferences.has(credential)) throw new Error(t("mcp.secretReferenceInvalid"));
    const issued = readReference(owner, credential);
    issuedReferences.set(credential, issued);
    resolvedCredentials.push([key, issued.secret]);
  }
  return { credentials: Object.fromEntries(resolvedCredentials), issuedReferences };
}

export async function saveWithMcpSecretReferences<Server>(
  owner: Actor,
  credentials: Record<string, string>,
  save: (readCredentials: () => Record<string, string>) => Promise<Server>,
): Promise<Server> {
  const resolved = resolveMcpSecretReferences(owner, credentials);
  for (const issued of resolved.issuedReferences.values()) issued.isConsumed = true;
  const readCredentials = () => {
    for (const [reference, issued] of resolved.issuedReferences) {
      if (references.get(reference) !== issued || issued.expiresAt <= Date.now())
        throw new Error(t("mcp.secretReferenceInvalid"));
    }
    return resolved.credentials;
  };
  const saved = await save(readCredentials).catch((error) => {
    for (const issued of resolved.issuedReferences.values()) issued.isConsumed = false;
    throw error;
  });
  for (const reference of resolved.issuedReferences.keys()) deleteReference(reference);
  return saved;
}
