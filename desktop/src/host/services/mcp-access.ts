import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { isManagedMcpActive } from "../../../../src/adapters/mcp/registry";
import type { ManagedMcp } from "../../../../src/domain/mcp-registry";
import type { Actor } from "../../../../src/application/actor";
import { readAgentAccounts } from "../../../../src/application/agent-accounts";
import { projectSpace, readSpaces } from "../../../../src/application/project-spaces";
import { mcpSessionState } from "../../../../src/domain/mcp-status";
import type { EngineId } from "../../../../src/domain/types";
import { mcpStatusLabel } from "../../../../src/presentation/commands/mcp-status";
import type { CommandResult } from "../../contracts/protocol";
import type { DesktopSession } from "../ports/session-port";
import { inspectNativeResource } from "../../../../src/application/native-inspection";

type Registry = CommandResult<"mcpRegistryList">;

export function mcpWorkspace(core: DesktopSession, rootId = core.conversation.workspace.activeRootId) {
  const { workspace } = core.conversation;
  const catalog = readSpaces(core.store);
  const spaceId = projectSpace(catalog, workspace.id);
  const space = catalog.spaces.find((space) => space.id === spaceId);
  const root = workspace.folders.find((folder) => folder.id === rootId);
  return [space?.name, workspace.name, root?.name !== workspace.name && root?.name].filter(Boolean).join(" / ");
}

export function mcpAgent(core: DesktopSession, engine: EngineId) {
  const account = readAgentAccounts(core.store).find((account) => account.id === engine);
  return [agentManifest(engine).name, account?.tag].filter(Boolean).join(" · ");
}

export function queueMcpChanges(
  context: { core: DesktopSession; liveSessions(): Iterable<DesktopSession> },
  name: string,
  server?: ManagedMcp,
  projectPath?: string,
) {
  for (const core of new Set([context.core, ...context.liveSessions()])) {
    const origin = core.main.metrics?.origin;
    if (!origin || core.closing || core.executionMode?.() === "isolated") continue;
    if (projectPath && projectPath !== origin) continue;
    if (core.main.managedMcpNames?.includes(name) || server && isManagedMcpActive(server, origin))
      core.invalidateMcpSession(name);
  }
}

function isExcludedFromInspection(core: DesktopSession, actor: Actor) {
  return !!(actor.sideQuestion || actor.task?.isolated || core.executionMode?.() === "isolated");
}

async function inspectActorMcps(core: DesktopSession, actor: Actor, servers: Registry["servers"]) {
  const { session, metrics, managedMcpNames } = actor;
  if (!session || !metrics || isExcludedFromInspection(core, actor)) return [];
  const names = servers.filter((server) =>
    isManagedMcpActive(server, metrics.origin) && server.signIn !== "needs-sign-in" &&
    (managedMcpNames?.includes(server.name) || actor.pendingMcpChanges?.has(server.name)));
  if (!names.length) return [];
  const needsInspection = names.some(({ name }) => !actor.pendingMcpChanges?.has(name));
  const native = needsInspection ? await inspectNativeResource(session, "mcp") : undefined;
  if (core.closing || actor.session !== session || core.actors.get(actor.id) !== actor) return [];
  const workspace = mcpWorkspace(core, metrics.projectId);
  const engine = mcpAgent(core, actor.engine);
  const agent = actor === core.main ? engine : [core.identity(actor).name, engine].join(" · ");
  return names.map(({ name }) => {
    const state = actor.pendingMcpChanges?.has(name) ? "reload" : mcpSessionState(native?.find((resource) => resource.name === name));
    return { name, session: { workspace, agent, state, label: mcpStatusLabel(state) } } as const;
  });
}

export async function describeMcpAccess(
  core: DesktopSession,
  liveSessions: Iterable<DesktopSession>,
  registry: Omit<Registry, "access">,
  projectPath?: string,
): Promise<Registry["access"]> {
  if (!registry.servers.length) return {};
  const workspace = mcpWorkspace(core);
  const agents = projectPath && core.executionMode?.() !== "isolated"
    ? core.availableEngines().filter((engine) => agentManifest(engine).staticCapabilities.mcp)
        .map((engine) => mcpAgent(core, engine))
    : [];
  const conversations = [...new Set([core, ...liveSessions])].filter((session) => !session.closing);
  const reports = await Promise.all(conversations.flatMap((session) =>
    [...session.actors.values()].map((actor) => inspectActorMcps(session, actor, registry.servers))));
  const connections = reports.flat();
  return Object.fromEntries(registry.servers.map((server) => {
    const blocked = registry.warnings?.some((warning) => warning.server === server.name);
    const eligible = !blocked && isManagedMcpActive(server, projectPath) ? agents : [];
    const sessions = connections.filter(({ name }) => name === server.name).map(({ session }) => session);
    return [server.name, { workspace, eligible, sessions }];
  }));
}
