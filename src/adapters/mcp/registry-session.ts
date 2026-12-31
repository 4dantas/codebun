import { resolve } from "node:path";
import type { ManagedMcp, McpWarning } from "../../domain/mcp-registry";
import type { CodebunInvocation, PortableMcp } from "../../domain/types";
import type { ManagedMcpOptions, PrivateServerOwner } from "../../ports/session-context";
import { t } from "../../i18n/core";
import { mcpSignInState } from "./oauth/credentials";
import { privateServerLaunchers, refreshPrivateServers, registerPrivateServer } from "./private-relay";
import { resolveManagedMcp } from "./registry-resolution";
import { registryRoot } from "./registry-files";
import { isManagedMcpActive, listManagedMcps } from "./registry-store";

function relayEnvironment(): Record<string, string> {
  const environment: Record<string, string> = { CODEBUN_REGISTRY_DIR: resolve(registryRoot()) };
  const backend = process.env.CODEBUN_SECRET_STORE?.trim();
  if (backend === "file" || backend === "keychain") environment.CODEBUN_SECRET_STORE = backend;
  if (process.platform === "linux" && backend !== "file") {
    for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const setting = process.env[key];
      if (setting) environment[key] = setting;
    }
  }
  return environment;
}

async function resolveSessionMcp(server: ManagedMcp, cwd: string | undefined, codebun: CodebunInvocation | undefined) {
  if (!server.oauth || server.transport !== "http") return resolveManagedMcp(server, cwd);
  if ((await mcpSignInState(server)) !== "signed-in")
    return { warning: { server: server.name, message: t("mcp.signInRequired", { name: server.name }) } };
  if (!codebun) return {};
  const relay: PortableMcp = {
    type: "stdio",
    command: codebun.command,
    args: [...codebun.args, "mcp-relay", server.name],
    env: relayEnvironment(),
  };
  return { config: relay };
}

interface PrivateTarget {
  actor: PrivateServerOwner;
  cwd: string;
  projectPath: string;
}

function registerBoundServer(server: ManagedMcp, config: PortableMcp, { actor, cwd, projectPath }: PrivateTarget) {
  registerPrivateServer(actor, {
    name: server.name, cwd: server.privateDirectory ?? cwd, project: projectPath, config, once: false, persistent: true,
    async isActive() {
      const activeServer = (await listManagedMcps()).find((candidate) => candidate.name === server.name);
      if (!activeServer || activeServer.privateBinding !== server.privateBinding) return false;
      return isManagedMcpActive(activeServer, projectPath);
    },
  });
}

interface SessionConnections {
  cwd?: string;
  target?: PrivateTarget;
  codebun?: CodebunInvocation;
  onWarning?: (warning: McpWarning) => void;
}

async function connectServer(server: ManagedMcp, { cwd, target, codebun, onWarning }: SessionConnections) {
  if (server.privateBinding && (!target || server.oauth)) return;
  const connection = await resolveSessionMcp(server, cwd, codebun);
  if (connection.warning) onWarning?.(connection.warning);
  if (!connection.config) return;
  if (server.privateBinding && target) return registerBoundServer(server, connection.config, target);
  return [server.name, connection.config] as [string, PortableMcp];
}

export async function activeManagedMcps(
  cwd?: string,
  { onWarning, projectPath = cwd, codebun, session }: ManagedMcpOptions = {},
): Promise<Record<string, PortableMcp>> {
  const active: Array<[string, PortableMcp]> = [];
  if (session) refreshPrivateServers(session.actor);
  const target = session && cwd && projectPath ? { actor: session.actor, cwd, projectPath } : undefined;
  for (const server of await listManagedMcps()) {
    if (!isManagedMcpActive(server, projectPath)) continue;
    const connected = await connectServer(server, { cwd, target, codebun, onWarning });
    if (connected) active.push(connected);
  }
  if (session && projectPath) active.push(...privateServerLaunchers(session.actor, session.bridge, projectPath));
  return Object.fromEntries(active);
}
