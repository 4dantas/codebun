import type { Actor, Coordinator } from "../../application/coordinator";
import type { ManagedMcpInput } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { approvePrivateUse, assertPrivateActor, validatePrivateValue } from "./private-approval";
import { visibleText } from "./private-command";
import { privateHttpsUrl } from "./private-https";
import { assertCredentialDestination } from "./oauth/credential-destination";
import { assertHttpUrl } from "./registry-resolution";
import { registerPrivateServer } from "./private-relay";
import { listManagedMcps, upsertManagedMcp } from "./registry";

const DIRECT_PROMPT = "secret:ask";
const MAX_PRIVATE_FIELDS = 12;
const MAX_TARGET_LENGTH = 4096;

function describeServer(server: ManagedMcpInput) {
  if (server.oauth || !server.enabled) throw new Error(t("mcp.privateUnavailable"));
  if (server.transport === "http") {
    const url = server.url ?? "";
    assertHttpUrl(url);
    assertCredentialDestination(url);
    if (url.includes("#") || url.includes("\\") || /\s/.test(url)) throw new Error(t("mcp.invalidToolInput"));
    server.url = new URL(url).protocol === "https:" ? privateHttpsUrl(url) : new URL(url).href;
    return server.url;
  }
  if (!server.command || server.args?.some((argument) => !argument))
    throw new Error(t("mcp.invalidToolInput"));
  return JSON.stringify([server.command, ...(server.args ?? [])]);
}

function validateKeys(keys: string[], field: "headers" | "env") {
  const pattern = field === "env" ? /^[a-z_]\w*$/i : /^(authorization|api-key|x-[a-z0-9-]+|private-token)$/i;
  if (
    keys.length > MAX_PRIVATE_FIELDS ||
    !keys.every((key) => pattern.test(key)) ||
    new Set(keys.map((key) => key.toLowerCase())).size !== keys.length
  )
    throw new Error(t("mcp.invalidToolInput"));
}

export function requestsPrivateSetup(credentials: Record<string, string> = {}) {
  return Object.values(credentials).some(
    (entry) => entry === DIRECT_PROMPT || entry.startsWith("secret-ref:"),
  );
}

function serverDirectories(core: Coordinator, actor: Actor) {
  const project =
    actor.metrics?.origin ??
    core.conversation.workspace.folders.find(
      (folder) => folder.id === (actor.task?.rootId ?? core.conversation.workspace.activeRootId),
    )?.path;
  return { project, cwd: actor.metrics?.cwd ?? project };
}

function isDisplayableTarget(destination: string, operation: string) {
  if (!visibleText.safeParse(destination).success) return false;
  return !/\p{Cf}|\$\{/u.test(destination + operation) && operation.length <= MAX_TARGET_LENGTH;
}

export async function configurePrivateServer(
  core: Coordinator,
  actor: Actor,
  server: ManagedMcpInput,
  readCredentials: () => Record<string, string>,
) {
  const field = server.transport === "http" ? "headers" : "env";
  const keys = Object.keys(server[field] ?? {});
  validateKeys(keys, field);
  const destination = describeServer(server);
  const { project, cwd } = serverDirectories(core, actor);
  const operation = JSON.stringify({
    server: server.name,
    [field]: keys,
    scope: server.scope,
    project: server.projectPath,
    cwd,
  });
  if (
    !project ||
    !cwd ||
    (server.projectPath && server.projectPath !== project) ||
    !isDisplayableTarget(destination, operation)
  )
    throw new Error(t("mcp.invalidToolInput"));
  const prompt = keys.filter((key) => server[field]?.[key] === DIRECT_PROMPT);
  if (prompt.length > 1 || keys.some((key) => !server[field]?.[key]?.match(/^secret(?:-ref:|:ask$)/)))
    throw new Error(t("mcp.invalidToolInput"));
  const { mode, secret } = await approvePrivateUse(core, actor, {
    kind: "mcp",
    label: prompt[0] ?? keys.join(", "),
    hasReference: !prompt.length,
    destination,
    operation,
  });
  const credentials = readCredentials();
  if (prompt[0]) credentials[prompt[0]] = validatePrivateValue(secret);
  for (const credential of Object.values(credentials)) validatePrivateValue(credential);
  if (mode === "device")
    return upsertManagedMcp(server, {
      privateCredentials: credentials,
      privateDirectory: field === "env" ? cwd : undefined,
    });
  if ((await listManagedMcps()).some((existing) => existing.name === server.name))
    throw new Error(t("mcp.alreadyAdded", { name: server.name }));
  const config =
    field === "env"
      ? { type: "stdio" as const, command: server.command, args: server.args, env: credentials }
      : { type: "http" as const, url: server.url, headers: credentials };
  assertPrivateActor(core, actor);
  registerPrivateServer(actor, {
    name: server.name,
    cwd,
    project,
    config,
    once: mode === "once",
    persistent: false,
  });
  return server;
}
