import { configurePrivateServer, requestsPrivateSetup } from "./private-server";
import { dropPrivateServers } from "./private-relay";
import { isPortableMcpReference } from "./environment-references";
import { resolve } from "node:path";
import * as z from "zod";
import type { Actor, Coordinator } from "../../application/coordinator";
import type { ManagedMcp } from "../../domain/mcp-registry";
import { activeRoot } from "../../domain/workspace";
import { t } from "../../i18n/core";
import { saveWithMcpSecretReferences, serializeAgentMcpWrite } from "./agent-mcp-secrets";
import {
  listManagedMcps,
  removeManagedMcp,
  toggleManagedMcp,
  upsertManagedMcp,
  validateMcpName,
} from "./registry";

export const requestSecretSchema = z.object({
  label: z.string().trim().min(1),
  purpose: z.string().trim().optional(),
});

export const updateMcpServerSchema = z.object({
  name: z.string().trim().min(1),
  remove: z.boolean().optional(),
  enabled: z.boolean().optional(),
  scope: z.enum(["global", "project"]).optional(),
  projectPath: z.string().trim().min(1).optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  url: z.string().trim().min(1).optional(),
  env: z.record(z.string()).optional(),
  headers: z.record(z.string()).optional(),
});

type ToolServerUpdate = z.infer<typeof updateMcpServerSchema>;
type ServerUpsert = Parameters<typeof upsertManagedMcp>[0];

function sessionDirectory(core: Coordinator, actor: Actor) {
  const workspace = core.conversation.workspace;
  return actor.metrics?.cwd ?? actor.task?.changeSet?.executionRoot ??
    workspace.folders.find((folder) => folder.id === actor.task?.rootId)?.path ??
    activeRoot(workspace).path;
}

function projectRoot(core: Coordinator, actor: Actor) {
  const workspace = core.conversation.workspace;
  return workspace.folders.find((folder) => folder.id === actor.task?.rootId)?.path ?? activeRoot(workspace).path;
}

function projectDirectory(core: Coordinator, actor: Actor, update: ToolServerUpdate, existing?: ManagedMcp) {
  if (update.projectPath) return resolve(sessionDirectory(core, actor), update.projectPath);
  if (update.scope !== "project" && existing?.projectPath) return existing.projectPath;
  return projectRoot(core, actor);
}

function fieldsKeptForTransport(existing: ManagedMcp | undefined, transport: ManagedMcp["transport"]) {
  if (!existing || existing.transport === transport) return existing;
  const { command, args, env, url, headers, oauth, secrets, privateBinding, privateDirectory, ...shared } = existing;
  return shared;
}

function serverUpdate(
  core: Coordinator,
  actor: Actor,
  update: ToolServerUpdate,
  existing: ManagedMcp | undefined,
): ServerUpsert {
  const { remove, ...configuration } = update;
  const isPrivate = requestsPrivateSetup(update.headers) || requestsPrivateSetup(update.env);
  const scope = update.scope ?? existing?.scope ?? (isPrivate ? "project" : "global");
  if (scope === "global" && update.projectPath)
    throw new Error(t("mcp.projectScopeRequired"));
  const projectPath = scope === "project" ? projectDirectory(core, actor, update, existing) : undefined;
  const transport = update.transport ?? (update.url ? "http" : update.command ? "stdio" : existing?.transport);
  if (!transport) throw new Error(t("mcp.transport", { name: update.name }));
  return {
    ...fieldsKeptForTransport(existing, transport),
    ...configuration,
    scope,
    projectPath,
    transport,
    enabled: update.enabled ?? existing?.enabled ?? true,
  };
}

async function saveServer(core: Coordinator, actor: Actor, server: ServerUpsert, update: ToolServerUpdate) {
  const field = server.transport === "http" ? "headers" : "env";
  const ignoredField = field === "headers" ? "env" : "headers";
  if (update[ignoredField] !== undefined)
    throw new Error(t("mcp.transportFields", { field: ignoredField, transport: server.transport }));
  const entries = server[field];
  if (entries && requestsPrivateSetup(entries))
    return saveWithMcpSecretReferences(actor, entries, readCredentials =>
      configurePrivateServer(core, actor, server, readCredentials));
  if (server.secrets?.[field]?.some(key => entries?.[key] === "")) throw new Error(t("mcp.privateUnavailable"));
  if (Object.values(entries ?? {}).some(entry => entry && !isPortableMcpReference(entry)))
    throw new Error(t("mcp.invalidToolInput"));
  return upsertManagedMcp(server);
}

export function updateMcpServer(core: Coordinator, actorId: string, update: ToolServerUpdate) {
  const actor = core.requireActor(actorId);
  const name = validateMcpName(update.name);
  const agent = core.identity(actor).name;
  return serializeAgentMcpWrite(name, async () => {
    const existing = (await listManagedMcps()).find((server) => server.name === name);
    if (update.remove) {
      const hadTemporary = dropPrivateServers(actor, name);
      core.invalidateMcpSession(name);
      if (existing) {
        await removeManagedMcp(name);
        core.announce(t("mcp.agentRemovedServer", { agent, name }));
      }
      return { name, removed: hadTemporary || !!existing };
    }
    if (update.enabled !== undefined && Object.keys(update).length === 2) {
      const server = await toggleManagedMcp(name, update.enabled);
      core.invalidateMcpSession(name);
      return { name, enabled: server.enabled };
    }
    const server = await saveServer(core, actor, serverUpdate(core, actor, { ...update, name }, existing), update);
    core.invalidateMcpSession(name);
    if (!existing) core.announce(t("mcp.agentAddedServer", { agent, name }));
    return { name, enabled: server.enabled };
  });
}
