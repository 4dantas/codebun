import { resolve } from "node:path";
import type { ManagedMcp, ManagedMcpInput, McpWarning } from "../../domain/mcp-registry";
import type { CodebunInvocation, PortableMcp } from "../../domain/types";
import { t } from "../../i18n/core";
import { isPortableMcpReference } from "./environment-references";
import { isEnabledInProject, setProjectVisibility } from "./project-visibility";
import { assertHttpUrl, resolveManagedMcp } from "./registry-resolution";
import { hasLiteralSecrets, removeUnusedMcpSecrets, storeMcpOAuthSecret, storeMcpSecrets } from "./registry-secrets";
import { mcpRegistryFile, readJsonArray, registryRoot, withRegistryFile, writeJson } from "./registry-files";
import { mcpSignInState, removeOAuthSignIn } from "./oauth/credentials";

export { CURATED_MCPS } from "./curated-mcps";
export { registryRoot } from "./registry-files";
export * from "./skills";

export function validateMcpName(name: string): string {
  const clean = name.trim();
  if (!clean || clean === "codebun" || clean === "codebun-proxy") {
    throw new Error(t("mcp.reservedName", { name: clean || "codebun" }));
  }
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) {
    throw new Error(t("mcp.unsupportedName", { name: clean }));
  }
  return clean;
}

function sanitizeStringRecord(
  fields?: Record<string, string>,
): Record<string, string> | undefined {
  if (!fields) return undefined;
  const entries = Object.entries(fields)
    .map(([key, template]) => [key.trim(), String(template)] as const)
    .filter(([key]) => key.length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

async function readManagedMcpRegistry(): Promise<ManagedMcp[]> {
  const mcps = await readJsonArray<ManagedMcp>(mcpRegistryFile());
  if (!mcps.some(hasLiteralSecrets)) return mcps;
  const migrated: ManagedMcp[] = [];
  for (const server of mcps) {
    migrated.push(hasLiteralSecrets(server) ? await storeMcpSecrets(server) : server);
  }
  await writeJson(mcpRegistryFile(), migrated);
  return migrated;
}

export function listManagedMcps(): Promise<ManagedMcp[]> {
  return withRegistryFile(mcpRegistryFile(), readManagedMcpRegistry);
}

type McpInput = ManagedMcpInput & { installedAt?: string };

function stdioFields(input: McpInput, name: string) {
  const command = input.command?.trim() ?? "";
  if (!command) throw new Error(t("mcp.transport", { name }));
  const args = Array.isArray(input.args)
    ? input.args.map((arg) => String(arg)).filter((arg) => arg.length > 0)
    : [];
  const env = sanitizeStringRecord(input.env);
  return {
    transport: "stdio" as const,
    command,
    ...(args.length ? { args } : {}),
    ...(env ? { env } : {}),
  };
}

function httpFields(input: McpInput) {
  const url = input.url?.trim() ?? "";
  if (!isPortableMcpReference(url)) assertHttpUrl(url);
  const headers = sanitizeStringRecord(input.headers);
  return {
    transport: "http" as const,
    url,
    ...(headers ? { headers } : {}),
  };
}

function createManagedMcp(input: McpInput, previous?: ManagedMcp): ManagedMcp {
  const name = validateMcpName(input.name);
  const scope = input.scope === "project" ? "project" : "global";
  const projectPath =
    scope === "project" ? input.projectPath?.trim() || undefined : undefined;
  if (scope === "project" && !projectPath) {
    throw new Error(t("registry.projectPathRequired"));
  }
  const connection =
    input.transport === "http" ? httpFields(input) : stdioFields(input, name);
  const disabledProjects = input.disabledProjects?.map((projectPath) => resolve(projectPath)) ?? previous?.disabledProjects;
  const oauth = connection.transport === "http" ? (input.oauth ?? previous?.oauth) : undefined;
  return {
    name,
    enabled: input.enabled ?? true,
    scope,
    ...(projectPath ? { projectPath } : {}),
    ...connection,
    ...(input.description?.trim()
      ? { description: input.description.trim() }
      : {}),
    installedAt: input.installedAt || previous?.installedAt || new Date().toISOString(),
    ...(disabledProjects ? { disabledProjects } : {}),
    ...(input.secrets ? { secrets: input.secrets } : {}),
    ...(oauth ? { oauth: { clientId: oauth.clientId, hasClientSecret: oauth.hasClientSecret ?? previous?.oauth?.hasClientSecret, scopes: oauth.scopes } } : {}),
  };
}

export function upsertManagedMcp(input: McpInput, options?: { createOnly?: boolean }): Promise<ManagedMcp> {
  return withRegistryFile(mcpRegistryFile(), async () => {
    const mcps = await readManagedMcpRegistry();
    const previous = mcps.find((server) => server.name === input.name.trim());
    if (previous && options?.createOnly) throw new Error(t("mcp.alreadyAdded", { name: previous.name }));
    const stored = await storeMcpSecrets(createManagedMcp(input, previous), previous);
    if (previous?.oauth && previous.url !== stored.url) await removeOAuthSignIn(previous);
    const server = await storeMcpOAuthSecret(stored, input.oauth?.clientSecret);
    await writeJson(mcpRegistryFile(), [...mcps.filter(({ name }) => name !== server.name), server]);
    if (previous) await removeUnusedMcpSecrets(previous, server);
    return server;
  });
}

export function toggleManagedMcp(
  name: string,
  enabled: boolean,
  projectPath?: string,
): Promise<ManagedMcp> {
  return withRegistryFile(mcpRegistryFile(), async () => {
    const mcps = await readManagedMcpRegistry();
    const index = mcps.findIndex((server) => server.name === name);
    const server = mcps[index];
    if (!server) throw new Error(t("registry.mcpNotFound", { name }));
    const updated = { ...server, ...setProjectVisibility(server, enabled, projectPath) };
    mcps[index] = updated;
    await writeJson(mcpRegistryFile(), mcps);
    return updated;
  });
}

export function removeManagedMcp(name: string): Promise<void> {
  return withRegistryFile(mcpRegistryFile(), async () => {
    const mcps = await readManagedMcpRegistry();
    await writeJson(mcpRegistryFile(), mcps.filter((server) => server.name !== name));
    const removed = mcps.find((server) => server.name === name);
    if (removed) await removeUnusedMcpSecrets(removed);
  });
}

export function isManagedMcpActive(server: ManagedMcp, projectPath?: string): boolean {
  return isEnabledInProject(server, projectPath) && (
    server.scope !== "project" ||
    !!(projectPath && server.projectPath && resolve(server.projectPath) === resolve(projectPath))
  );
}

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

export async function activeManagedMcps(
  cwd?: string,
  onWarning?: (warning: McpWarning) => void,
  projectPath = cwd,
  codebun?: CodebunInvocation,
): Promise<Record<string, PortableMcp>> {
  const active: Array<[string, PortableMcp]> = [];
  for (const server of await listManagedMcps()) {
    if (!isManagedMcpActive(server, projectPath)) continue;
    const connection = await resolveSessionMcp(server, cwd, codebun);
    if (connection.config) active.push([server.name, connection.config]);
    if (connection.warning) onWarning?.(connection.warning);
  }
  return Object.fromEntries(active);
}
