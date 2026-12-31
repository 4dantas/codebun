import { join } from "node:path";
import { readJsonArray, registryRoot, withRegistryFile, writeJson } from "./registry-files";

import { secretScopeLevels, type SecretScopeLevel } from "../../domain/types";

export interface NamedSecret {
  name: string;
  scope: SecretScopeLevel;
  scopeId?: string;
  createdAt: string;
  lastUsedAt?: string;
  destinations: string[];
}

export type SecretIdentity = Pick<NamedSecret, "name" | "scope" | "scopeId">;
export interface SecretContext {
  projectId: string;
  spaceId: string;
}

const NAMED_SECRET_SERVICE = "codebun.named-secrets";
const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_REMEMBERED_DESTINATIONS = 8;

export const namedSecretsFile = () => join(registryRoot(), "named-secrets.json");

export const isSecretName = (name: unknown): name is string =>
  typeof name === "string" && SECRET_NAME_PATTERN.test(name);

export function suggestSecretName(label: string) {
  const words = label
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^[_0-9]+|_+$/g, "")
    .slice(0, 64)
    .replace(/_+$/, "");
  return words || "SECRET";
}

export function scopeIdentity(name: string, scope: SecretScopeLevel, context: SecretContext): SecretIdentity {
  if (scope === "global") return { name, scope };
  return { name, scope, scopeId: scope === "project" ? context.projectId : context.spaceId };
}

const isSameSecret = (saved: SecretIdentity, wanted: SecretIdentity) =>
  saved.name === wanted.name && saved.scope === wanted.scope && saved.scopeId === wanted.scopeId;

const keychainEntry = ({ name, scope, scopeId }: SecretIdentity) => ({
  service: NAMED_SECRET_SERVICE,
  name: [scope, scopeId ?? "", name].join("/"),
});

function isNamedSecret(entry: NamedSecret) {
  return (
    isSecretName(entry?.name) &&
    secretScopeLevels.includes(entry.scope) &&
    (entry.scope === "global" ? entry.scopeId === undefined : typeof entry.scopeId === "string") &&
    Array.isArray(entry.destinations)
  );
}

async function readIndex() {
  return (await readJsonArray<NamedSecret>(namedSecretsFile())).filter(isNamedSecret);
}

export function listNamedSecrets(): Promise<NamedSecret[]> {
  return withRegistryFile(namedSecretsFile(), readIndex);
}

export async function availableNamedSecrets(context: SecretContext) {
  const saved = await listNamedSecrets();
  return secretScopeLevels.flatMap((scope) =>
    saved.filter((entry) => isSameSecret(entry, scopeIdentity(entry.name, scope, context))),
  );
}

export function saveNamedSecret(identity: SecretIdentity, secret: string) {
  return withRegistryFile(namedSecretsFile(), async () => {
    const saved = await readIndex();
    const previous = saved.find((entry) => isSameSecret(entry, identity));
    await Bun.secrets.set({ ...keychainEntry(identity), value: secret, persist: "local" });
    const entry: NamedSecret = {
      ...identity,
      createdAt: previous?.createdAt ?? new Date().toISOString(),
      lastUsedAt: previous?.lastUsedAt,
      destinations: previous?.destinations ?? [],
    };
    await writeJson(namedSecretsFile(), [...saved.filter((other) => other !== previous), entry]);
    return entry;
  });
}

export async function readNamedSecretValue(identity: SecretIdentity) {
  return (await Bun.secrets.get(keychainEntry(identity))) ?? undefined;
}

export function recordNamedSecretUse(identity: SecretIdentity, destination: string) {
  return withRegistryFile(namedSecretsFile(), async () => {
    const saved = await readIndex();
    const used = saved.find((entry) => isSameSecret(entry, identity));
    if (!used) return;
    used.lastUsedAt = new Date().toISOString();
    used.destinations = [destination, ...used.destinations.filter((known) => known !== destination)].slice(
      0,
      MAX_REMEMBERED_DESTINATIONS,
    );
    await writeJson(namedSecretsFile(), saved);
  });
}

export function removeNamedSecret(identity: SecretIdentity) {
  return withRegistryFile(namedSecretsFile(), async () => {
    const saved = await readIndex();
    await Bun.secrets.delete(keychainEntry(identity));
    await writeJson(
      namedSecretsFile(),
      saved.filter((entry) => !isSameSecret(entry, identity)),
    );
  });
}

export function moveNamedSecret(identity: SecretIdentity, destination: SecretIdentity, replacement?: string) {
  return withRegistryFile(namedSecretsFile(), async () => {
    const saved = await readIndex();
    const moved = saved.find((entry) => isSameSecret(entry, identity));
    if (!moved || saved.some((entry) => isSameSecret(entry, destination))) return false;
    const secret = replacement ?? (await Bun.secrets.get(keychainEntry(identity)));
    if (!secret) return false;
    await Bun.secrets.set({ ...keychainEntry(destination), value: secret, persist: "local" });
    await Bun.secrets.delete(keychainEntry(identity));
    const { scopeId: _previousScopeId, ...kept } = moved;
    await writeJson(namedSecretsFile(), [...saved.filter((entry) => entry !== moved), { ...kept, ...destination }]);
    return true;
  });
}
