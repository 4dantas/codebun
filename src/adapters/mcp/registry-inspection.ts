import type { McpRegistryTestResult } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { probeUpstreamMcp } from "./proxy";
import { CURATED_MCPS, isManagedMcpActive, listManagedMcps } from "./registry";
import { resolveManagedMcp } from "./registry-resolution";
import { mcpSignInState, readOAuthCredentials } from "./oauth/credentials";
import type { PortableMcp } from "../../domain/types";
import { isCredentialDestination } from "./oauth/credential-destination";

export async function describeMcpRegistry(projectPath?: string) {
  const servers = await Promise.all((await listManagedMcps()).map(async (server) => {
    const signIn = await mcpSignInState(server);
    const name = server.name;
    if (!isManagedMcpActive(server, projectPath)) return { server: { ...server, signIn } };
    const warning = signIn === "needs-sign-in"
      ? { server: name, message: t("mcp.serverNeedsSignIn", { name }) }
      : (await resolveManagedMcp(server, projectPath)).warning;
    return { server: { ...server, signIn }, warning };
  }));
  const warnings = servers.flatMap(({ warning }) => warning ? [warning] : []);
  return { servers: servers.map(({ server }) => server), curated: CURATED_MCPS, warnings };
}

async function withOAuthBearer(name: string, config: PortableMcp): Promise<PortableMcp> {
  const { accessToken } = await readOAuthCredentials(name);
  if (config.type !== "http" || !accessToken || !isCredentialDestination(config.url ?? "")) return config;
  return { ...config, headers: { ...config.headers, Authorization: `Bearer ${accessToken}` } };
}

export async function testManagedMcp(name: string, projectPath?: string): Promise<McpRegistryTestResult> {
  const server = (await listManagedMcps()).find((candidate) => candidate.name === name);
  if (!server) return { ok: false, tools: [], error: t("registry.mcpNotFound", { name }) };
  const cwd = projectPath ?? server.projectPath ?? process.cwd();
  const signIn = await mcpSignInState(server);
  if (signIn === "needs-sign-in") {
    return { ok: false, tools: [], error: t("mcp.serverNeedsSignIn", { name }), needsSignIn: true };
  }
  const connection = await resolveManagedMcp(server, cwd);
  if (!connection.config) {
    return { ok: false, tools: [], error: connection.warning?.message, missingVariables: connection.missingVariables };
  }
  const config = signIn === "signed-in" ? await withOAuthBearer(name, connection.config) : connection.config;
  return probeUpstreamMcp(name, config, cwd);
}
