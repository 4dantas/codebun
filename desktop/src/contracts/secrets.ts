import type { SecretScopeLevel } from "../../../src/domain/types";

export interface SavedSecretIdentity {
  name: string;
  scope: SecretScopeLevel;
  scopeId?: string;
}
export interface SavedSecretScope {
  scope: SecretScopeLevel;
  scopeId?: string;
  label: string;
}
export interface SavedSecretRow extends SavedSecretIdentity {
  scopeLabel: string;
  createdAt: string;
  lastUsedAt?: string;
  destinations: string[];
}
export interface SavedSecrets {
  secrets: SavedSecretRow[];
  scopes: SavedSecretScope[];
  serverCredentials: { server: string; keys: string[] }[];
}
export interface SecretCommands {
  savedSecrets(): SavedSecrets;
  savedSecretRemove(input: SavedSecretIdentity): SavedSecrets;
  savedSecretAdd(input: SavedSecretIdentity & { secret: string }): SavedSecrets;
  savedSecretEdit(
    input: SavedSecretIdentity & { destination: Omit<SavedSecretIdentity, "name">; secret?: string },
  ): SavedSecrets;
}
