import {
  isSecretName,
  listNamedSecrets,
  moveNamedSecret,
  removeNamedSecret,
  saveNamedSecret,
  type SecretIdentity,
} from "../../../../src/adapters/mcp/named-secrets";
import { validatePrivateValue } from "../../../../src/adapters/mcp/private-approval";
import { listManagedMcps } from "../../../../src/adapters/mcp/registry";
import { textIn } from "../../../../src/i18n/core";
import type { SavedSecretIdentity, SavedSecretScope, SavedSecrets } from "../../contracts/secrets";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import { projectSummaries } from "../sessions/host-projects";
import { readSpaces } from "../sessions/project-spaces";

function knownScopes<Session extends DesktopSession>(context: HostCommandsContext<Session>): SavedSecretScope[] {
  const { store } = context.core;
  const defaultSpaceName = textIn(context.locale, "host.defaultSpace");
  return [
    { scope: "global", label: "" },
    ...readSpaces(store).spaces.map((space) => ({
      scope: "space" as const,
      scopeId: space.id,
      label: space.name || defaultSpaceName,
    })),
    ...projectSummaries(store, undefined).map((project) => ({
      scope: "project" as const,
      scopeId: project.workspaceId,
      label: project.name,
    })),
  ];
}

const isSameScope = (
  first: Omit<SavedSecretIdentity, "name">,
  second: Omit<SavedSecretIdentity, "name">,
) => first.scope === second.scope && first.scopeId === second.scopeId;

const identityOf = ({ name, scope, scopeId }: SavedSecretIdentity): SecretIdentity =>
  scope === "global" ? { name, scope } : { name, scope, scopeId };

async function describeSavedSecrets<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
): Promise<SavedSecrets> {
  const scopes = knownScopes(context);
  const scopeLabel = (secret: SecretIdentity) =>
    scopes.find((known) => isSameScope(known, secret))?.label ??
    secret.scopeId ??
    "";
  const secrets = (await listNamedSecrets())
    .map((secret) => ({ ...secret, scopeLabel: scopeLabel(secret) }))
    .sort((first, second) => first.name.localeCompare(second.name));
  const serverCredentials = (await listManagedMcps())
    .map((server) => ({
      server: server.name,
      keys: [...(server.secrets?.env ?? []), ...(server.secrets?.headers ?? []), ...(server.oauth ? ["OAuth"] : [])],
    }))
    .filter((server) => server.keys.length);
  return { secrets, scopes, serverCredentials };
}

const storageFailure = <Session extends DesktopSession>(context: HostCommandsContext<Session>) =>
  new Error(textIn(context.locale, "mcp.secretStorageFailed"));

const isSaved = async (identity: SecretIdentity) =>
  (await listNamedSecrets()).some((saved) => saved.name === identity.name && isSameScope(saved, identity));

const isKnownScope = <Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  identity: SecretIdentity,
) => knownScopes(context).some((known) => isSameScope(known, identity));

const storeSecret = <Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  identity: SecretIdentity,
  secret: string,
) =>
  saveNamedSecret(identity, secret).catch(() => {
    throw storageFailure(context);
  });

async function requireSaved<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  input: SavedSecretIdentity,
) {
  const identity = identityOf(input);
  if (!(await isSaved(identity))) throw new Error(textIn(context.locale, "mcp.secretMissing"));
  return identity;
}

export function secretCommands<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  return {
    savedSecrets: () => describeSavedSecrets(context),
    savedSecretRemove: async (input) => {
      await removeNamedSecret(await requireSaved(context, input)).catch(() => {
        throw storageFailure(context);
      });
      return describeSavedSecrets(context);
    },
    savedSecretAdd: async (input) => {
      const identity = identityOf(input);
      if (!isSecretName(identity.name) || !isKnownScope(context, identity))
        throw new Error(textIn(context.locale, "mcp.secretNameInvalid"));
      const secret = validatePrivateValue(input.secret);
      if (await isSaved(identity)) throw new Error(textIn(context.locale, "mcp.secretNameTaken"));
      await storeSecret(context, identity, secret);
      return describeSavedSecrets(context);
    },
    savedSecretEdit: (input) => editSavedSecret(context, input),
  } satisfies Partial<Handlers>;
}

async function editSavedSecret<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  input: Parameters<Handlers["savedSecretEdit"]>[0],
) {
  const identity = await requireSaved(context, input);
  const destination = identityOf({ ...input.destination, name: identity.name });
  const secret = input.secret === undefined ? undefined : validatePrivateValue(input.secret);
  if (isSameScope(identity, destination)) {
    if (secret !== undefined) await storeSecret(context, identity, secret);
    return describeSavedSecrets(context);
  }
  const hasMoved =
    isKnownScope(context, destination) && (await moveNamedSecret(identity, destination, secret).catch(() => false));
  if (!hasMoved) throw new Error(textIn(context.locale, "mcp.secretMoveFailed"));
  return describeSavedSecrets(context);
}
