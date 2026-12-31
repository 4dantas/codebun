import { readPrivateCredential } from "./private-accounts";
import { resolve } from "node:path";
import type { ManagedMcp, McpWarning } from "../../domain/mcp-registry";
import type { PortableMcp } from "../../domain/types";
import { t } from "../../i18n/core";
import { expandMcpReferences } from "./environment-references";
import { mcpSecretAccount, secretStore } from "./secret-store";

interface ManagedMcpConnection {
  config?: PortableMcp;
  warning?: McpWarning;
  missingVariables?: string[];
}


export function assertHttpUrl(url: string) {
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  if (protocol !== "http:" && protocol !== "https:") throw new Error(t("mcp.urlProtocol"));
}

type ExpandReference = (template: string) => string;

async function resolveSecretField(
  server: ManagedMcp,
  field: "env" | "headers",
  expand: ExpandReference,
  missingSecrets: Set<string>,
) {
  const entries = await Promise.all(Object.entries(server[field] ?? {}).map(async ([key, template]) => {
    if (!server.secrets?.[field]?.includes(key)) return [key, expand(template)] as const;
    const storedSecret = server.privateBinding
      ? await readPrivateCredential(server, field, key)
      : await secretStore().read(mcpSecretAccount(server.name, field, key));
    if (storedSecret == null) missingSecrets.add(key);
    return [key, storedSecret ?? ""] as const;
  }));
  return Object.fromEntries(entries);
}

async function resolvePortableConfig(
  server: ManagedMcp,
  expand: ExpandReference,
  missingSecrets: Set<string>,
): Promise<PortableMcp | undefined> {
  if (server.transport === "stdio" && server.command) {
    return {
      type: "stdio",
      command: expand(server.command),
      args: (server.args ?? []).map(expand),
      env: await resolveSecretField(server, "env", expand, missingSecrets),
    };
  }
  if (server.transport === "http" && server.url) {
    return {
      type: "http",
      url: expand(server.url),
      headers: await resolveSecretField(server, "headers", expand, missingSecrets),
    };
  }
}

export function missingMcpVariablesWarning(name: string, missingVariables: string[]): McpWarning {
  return {
    server: name,
    message: t("mcp.serverMissingVariables", { name, names: missingVariables.join(", ") }),
  };
}

export async function resolveManagedMcp(server: ManagedMcp, cwd?: string): Promise<ManagedMcpConnection> {
  const missingVariables = new Set<string>();
  const missingSecrets = new Set<string>();
  const workspaceFolder = cwd ? resolve(cwd) : undefined;
  const config = await resolvePortableConfig(server, (template) => expandMcpReferences(template, {
    workspaceFolder,
    missingVariables,
    expandOther: (variable) => { throw new Error(t("mcp.ideVariable", { variable })); },
  }), missingSecrets).catch((error: Error) => ({ error }));
  const name = server.name;
  if (missingVariables.size) {
    const names = [...missingVariables];
    return { warning: missingMcpVariablesWarning(name, names), missingVariables: names };
  }
  if (missingSecrets.size) {
    return { warning: { server: name, message: t("mcp.serverMissingSecrets", { name, names: [...missingSecrets].join(", ") }) } };
  }
  if (config && "error" in config) {
    return { warning: { server: name, message: t("mcp.serverInvalidConfig", { name }) } };
  }
  try {
    if (!config || (config.type === "stdio" && !config.command)) throw new Error();
    if (config.type === "http") assertHttpUrl(config.url ?? "");
    return { config };
  } catch {
    return { warning: { server: name, message: t("mcp.serverInvalidConfig", { name }) } };
  }
}
