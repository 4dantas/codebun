import { createHash, randomUUID } from "node:crypto";
import type { Actor, Coordinator } from "../../application/coordinator";
import { projectSpace, readSpaces } from "../../application/project-spaces";
import { secretScopeLevels, type Permission, type PermissionAnswer } from "../../domain/types";
import { getWorkspaceScopeId } from "../../domain/workspace-scope";
import { t } from "../../i18n/core";
import {
  availableNamedSecrets,
  isSecretName,
  readNamedSecretValue,
  recordNamedSecretUse,
  saveNamedSecret,
  scopeIdentity,
  suggestSecretName,
  type SecretContext,
  type SecretIdentity,
} from "./named-secrets";

type PrivateUse = NonNullable<Permission["privateUse"]>;
type Approval = Pick<PrivateUse, "kind" | "destination" | "operation" | "screenId" | "hasReference"> & {
  label: string;
  purpose?: string;
  name?: string;
  cancelled?: AbortSignal;
};
type SessionVault = { cache: Map<string, string>; sessionKey: string; context: SecretContext };
const MAX_SECRET_LENGTH = 8192;
const LEGACY_DEVICE_SERVICE = "codebun.private-operations";
const sessions = new WeakMap<Coordinator, Map<string, string>>();

export function clearPrivateApprovals(core: Coordinator) {
  sessions.delete(core);
}

const mayNoLongerUseSecrets = (core: Coordinator, actor: Actor) =>
  actor.stopRequested || actor.sideQuestion || actor === core.attendant;

export function assertPrivateActor(core: Coordinator, actor: Actor) {
  if (
    core.closing ||
    core.actor(actor.id) !== actor ||
    mayNoLongerUseSecrets(core, actor) ||
    core.conversation.mode === "plan"
  )
    throw new Error(t("mcp.secretCancelled"));
}

function legacyOperationAccount(core: Coordinator, actor: Actor, request: Approval) {
  const workspace = core.conversation.workspace;
  const identity = [
    workspace.id,
    actor.task?.rootId ?? workspace.activeRootId,
    request.kind,
    request.destination,
    request.operation,
    request.label,
  ];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function isAcceptableSecret(secret?: string | null): secret is string {
  if (typeof secret !== "string" || !secret.trim()) return false;
  return !/[\r\n\0]/.test(secret) && secret.length <= MAX_SECRET_LENGTH;
}

export function validatePrivateValue(secret?: string | null): string {
  if (!isAcceptableSecret(secret)) throw new Error(t("mcp.secretRequired"));
  return secret;
}

async function accessDevice<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    throw new Error(t("mcp.secretStorageFailed"));
  }
}

function chosenIdentity(answer: PermissionAnswer, context: SecretContext) {
  const { secretName, secretScope } = answer;
  if (!isSecretName(secretName) || !secretScope || !secretScopeLevels.includes(secretScope))
    throw new Error(t("mcp.secretNameInvalid"));
  return scopeIdentity(secretName, secretScope, context);
}

type TypedMode = "once" | "conversation" | "device";

const isTypedMode = (mode: string): mode is TypedMode =>
  mode === "once" || mode === "conversation" || mode === "device";

async function recordUse(identity: SecretIdentity, request: Approval) {
  await accessDevice(() => recordNamedSecretUse(identity, request.destination));
}

async function keepTypedSecret(
  mode: TypedMode,
  answer: PermissionAnswer,
  request: Approval,
  vault: SessionVault,
) {
  const secret = request.hasReference ? undefined : validatePrivateValue(answer.secret);
  if (request.kind === "mcp" || !secret) return { mode, secret };
  if (mode === "conversation") vault.cache.set(vault.sessionKey, secret);
  if (mode === "device") {
    const identity = chosenIdentity(answer, vault.context);
    await accessDevice(() => saveNamedSecret(identity, secret));
    await recordUse(identity, request);
  }
  return { mode, secret };
}

async function readSavedSecret(answer: PermissionAnswer, request: Approval, vault: SessionVault) {
  const identity = chosenIdentity(answer, vault.context);
  const saved = await accessDevice(() => readNamedSecretValue(identity));
  if (!saved) throw new Error(t("mcp.secretMissing"));
  await recordUse(identity, request);
  return validatePrivateValue(saved);
}

async function resolvePrivateAnswer(answer: PermissionAnswer, request: Approval, vault: SessionVault) {
  const mode = answer.secretMode ?? "once";
  if (isTypedMode(mode)) return keepTypedSecret(mode, answer, request, vault);
  if (request.kind === "mcp" || answer.secret !== undefined) throw new Error(t("mcp.secretCancelled"));
  if (mode === "reuseConversation")
    return { mode, secret: validatePrivateValue(vault.cache.get(vault.sessionKey)) };
  if (mode === "saved") return { mode, secret: await readSavedSecret(answer, request, vault) };
  throw new Error(t("mcp.secretCancelled"));
}

async function adoptLegacySecret(legacyAccount: string, identity: SecretIdentity) {
  const legacyEntry = { service: LEGACY_DEVICE_SERVICE, name: legacyAccount };
  const legacySecret = await Bun.secrets.get(legacyEntry).catch(() => null);
  if (!legacySecret) return;
  if (!(await readNamedSecretValue(identity))) await saveNamedSecret(identity, legacySecret);
  await Bun.secrets.delete(legacyEntry);
}

function secretScopes(core: Coordinator) {
  const workspace = core.conversation.workspace;
  const catalog = readSpaces(core.store);
  const spaceId = projectSpace(catalog, workspace.id);
  const spaceName = catalog.spaces.find((space) => space.id === spaceId)?.name || t("host.defaultSpace");
  return {
    context: { projectId: getWorkspaceScopeId(workspace), spaceId },
    scopes: [
      { scope: "project" as const, label: workspace.name },
      { scope: "space" as const, label: spaceName },
      { scope: "global" as const, label: "" },
    ],
  };
}

async function describeNamedSecrets(core: Coordinator, actor: Actor, request: Approval) {
  const { context, scopes } = secretScopes(core);
  const suggestedName = request.name ?? suggestSecretName(request.label);
  await adoptLegacySecret(
    legacyOperationAccount(core, actor, request),
    scopeIdentity(suggestedName, "project", context),
  ).catch(() => {});
  const savedSecrets = (await availableNamedSecrets(context)).map(({ name, scope }) => ({ name, scope }));
  return { context, suggestedName, scopes, savedSecrets };
}

export async function approvePrivateUse(core: Coordinator, actor: Actor, request: Approval) {
  assertPrivateActor(core, actor);
  const { label, purpose, name: _requestedName, cancelled, ...details } = request;
  const cache = sessions.get(core) ?? new Map<string, string>();
  sessions.set(core, cache);
  const named = request.kind === "mcp" ? undefined : await describeNamedSecrets(core, actor, request);
  assertPrivateActor(core, actor);
  if (cancelled?.aborted) throw new Error(t("mcp.secretCancelled"));
  const { context, ...offered } = named ?? secretScopes(core);
  const sessionKey = named?.suggestedName ?? "";
  const answer = await core.requestPermission(actor.id, {
    id: randomUUID(),
    kind: "secret",
    title: t("mcp.secretRequestTitle"),
    detail: purpose ?? "",
    questions: [{ question: label }],
    privateUse: { ...details, ...(named ? offered : {}), hasSessionSecret: !!named && cache.has(sessionKey) },
  });
  if (answer.allow !== true || sessions.get(core) !== cache) throw new Error(t("mcp.secretCancelled"));
  assertPrivateActor(core, actor);
  const approved = await resolvePrivateAnswer(answer, request, { cache, sessionKey, context });
  assertPrivateActor(core, actor);
  return approved;
}
