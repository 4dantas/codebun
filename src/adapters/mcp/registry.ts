import type { ManagedMcp } from "../../domain/mcp-registry";
import { resolve } from "node:path";
import type { PortableMcp } from "../../domain/types";
import { t } from "../../i18n/core";
import { mcpRegistryFile, readJsonArray, writeJson } from "./registry-files";

export { CURATED_MCPS } from "./curated-mcps";
export { registryRoot } from "./registry-files";
export * from "./skills";

function validateMcpName(name: string): string {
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
  value?: Record<string, string>,
): Record<string, string> | undefined {
  if (!value) return undefined;
  const entries = Object.entries(value)
    .map(([key, value]) => [key.trim(), String(value)] as const)
    .filter(([key]) => key.length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export async function listManagedMcps(): Promise<ManagedMcp[]> {
  return readJsonArray<ManagedMcp>(mcpRegistryFile());
}

type McpInput = Omit<ManagedMcp, "installedAt"> & { installedAt?: string };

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

function assertHttpUrl(url: string) {
  let protocol = "";
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new Error(t("mcp.urlProtocol"));
  }
  if (protocol !== "http:" && protocol !== "https:")
    throw new Error(t("mcp.urlProtocol"));
}

function httpFields(input: McpInput) {
  const url = input.url?.trim() ?? "";
  assertHttpUrl(url);
  const headers = sanitizeStringRecord(input.headers);
  return {
    transport: "http" as const,
    url,
    ...(headers ? { headers } : {}),
  };
}

export async function upsertManagedMcp(input: McpInput): Promise<ManagedMcp> {
  const name = validateMcpName(input.name);
  const scope = input.scope === "project" ? "project" : "global";
  const projectPath =
    scope === "project" ? input.projectPath?.trim() || undefined : undefined;
  if (scope === "project" && !projectPath) {
    throw new Error(t("registry.projectPathRequired"));
  }
  const connection =
    input.transport === "http" ? httpFields(input) : stdioFields(input, name);
  const record: ManagedMcp = {
    name,
    enabled: input.enabled ?? true,
    scope,
    ...(projectPath ? { projectPath } : {}),
    ...connection,
    ...(input.description?.trim()
      ? { description: input.description.trim() }
      : {}),
    installedAt: input.installedAt || new Date().toISOString(),
  };

  const mcps = await listManagedMcps();
  const next = mcps.filter((server) => server.name !== name);
  next.push(record);
  await writeJson(mcpRegistryFile(), next);
  return record;
}

export async function toggleManagedMcp(
  name: string,
  enabled: boolean,
): Promise<ManagedMcp> {
  const mcps = await listManagedMcps();
  const index = mcps.findIndex((server) => server.name === name);
  if (index < 0) throw new Error(t("registry.mcpNotFound", { name }));
  const updated: ManagedMcp = { ...mcps[index]!, enabled };
  mcps[index] = updated;
  await writeJson(mcpRegistryFile(), mcps);
  return updated;
}

export async function removeManagedMcp(name: string): Promise<void> {
  const mcps = await listManagedMcps();
  const next = mcps.filter((server) => server.name !== name);
  await writeJson(mcpRegistryFile(), next);
}

function expandRegistryValue(value: string, cwd?: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (full, variable: string) => {
    if (variable === "workspaceFolder" && cwd) return cwd;
    if (variable.startsWith("env:"))
      return process.env[variable.slice(4)] ?? full;
    return full;
  });
}

function isInScope(server: ManagedMcp, resolvedCwd: string | undefined) {
  if (server.scope !== "project") return true;
  if (!resolvedCwd || !server.projectPath) return false;
  return resolve(server.projectPath) === resolvedCwd;
}

function portableConfig(
  server: ManagedMcp,
  resolvedCwd: string | undefined,
): PortableMcp | undefined {
  const expand = (value: string) => expandRegistryValue(value, resolvedCwd);
  const expandValues = (record: Record<string, string> | undefined) =>
    Object.fromEntries(
      Object.entries(record ?? {}).map(([key, value]) => [key, expand(value)]),
    );
  if (server.transport === "stdio" && server.command)
    return {
      type: "stdio",
      command: expand(server.command),
      args: (server.args ?? []).map(expand),
      env: expandValues(server.env),
    };
  if (server.transport === "http" && server.url)
    return {
      type: "http",
      url: expand(server.url),
      headers: expandValues(server.headers),
    };
}

export async function activeManagedMcps(
  cwd?: string,
): Promise<Record<string, PortableMcp>> {
  const mcps = await listManagedMcps();
  const resolvedCwd = cwd ? resolve(cwd) : undefined;
  const active: Record<string, PortableMcp> = {};
  for (const server of mcps) {
    if (!server.enabled || !isInScope(server, resolvedCwd)) continue;
    const config = portableConfig(server, resolvedCwd);
    if (config) active[server.name] = config;
  }
  return active;
}
