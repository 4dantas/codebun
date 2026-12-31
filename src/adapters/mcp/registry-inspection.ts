import { probePrivateServer } from "./private-relay";
import { secretNamesInFile, mcpSecretPrefix } from "./secret-store";
import type { McpRegistryTestResult } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { probeUpstreamMcp } from "./proxy";
import { CURATED_MCPS, isManagedMcpActive, listManagedMcps } from "./registry";
import { resolveManagedMcp } from "./registry-resolution";
import { mcpSignInState } from "./oauth/credentials";

export async function describeMcpRegistry(projectPath?: string) {
  const servers = await Promise.all((await listManagedMcps()).map(async (server) => {
    const signIn = await mcpSignInState(server);
    const name = server.name;
    const described = { ...server, signIn, secretsInFile: await secretNamesInFile(mcpSecretPrefix(name)) };
    if (!isManagedMcpActive(server, projectPath)) return { server: described };
    const warning = signIn === "needs-sign-in"
      ? { server: name, message: t("mcp.serverNeedsSignIn", { name }) }
      : (await resolveManagedMcp(server, projectPath)).warning;
    return { server: described, warning };
  }));
  const warnings = servers.flatMap(({ warning }) => warning ? [warning] : []);
  return { servers: servers.map(({ server }) => server), curated: CURATED_MCPS, warnings };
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
  if (server.privateBinding) return probePrivateServer(name, connection.config, server.privateDirectory ?? cwd);
  return probeUpstreamMcp(name, connection.config, cwd, signIn === "signed-in");
}
