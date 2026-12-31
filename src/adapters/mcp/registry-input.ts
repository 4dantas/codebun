import { resolve } from "node:path";
import type { ManagedMcp, ManagedMcpInput } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { isPortableMcpReference } from "./environment-references";
import { assertHttpUrl } from "./registry-resolution";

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

export type McpInput = ManagedMcpInput & { installedAt?: string };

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

export function createManagedMcp(input: McpInput, previous?: ManagedMcp): ManagedMcp {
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
