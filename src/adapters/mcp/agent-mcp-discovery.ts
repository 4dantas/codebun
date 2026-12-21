import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as toml from "@iarna/toml";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { DiscoveredMcp } from "../../domain/mcp-registry";
import { agentManifests, listUserMcpConfigPaths } from "../engines/manifest";
import { isImportableMcpReference } from "./environment-references";
import { listManagedMcps } from "./registry";

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

type NativeMcp = Omit<DiscoveredMcp, "agents" | "alreadyAdded">;

interface DiscoveryOptions {
  projectPaths?: string[];
  home?: string;
}

function asRecord(entry: unknown): Record<string, unknown> {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? entry as Record<string, unknown>
    : {};
}

function stringEntries(entry: unknown): Array<[string, string]> {
  return Object.entries(asRecord(entry)).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
}

function stringArray(entry: unknown): string[] {
  return Array.isArray(entry)
    ? entry.filter((member): member is string => typeof member === "string")
    : [];
}

function importedVariables(entries: Array<[string, string]>) {
  const blankedKeys: string[] = [];
  const variables = Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)).map(
    ([key, template]) => {
      if (isImportableMcpReference(template)) return [key, template];
      blankedKeys.push(key);
      return [key, ""];
    },
  ));
  return { variables, blankedKeys };
}

function discoverStdio(name: string, command: string, server: Record<string, unknown>): NativeMcp {
  const { variables, blankedKeys } = importedVariables(stringEntries(server.env));
  const passedThrough = stringArray(server.env_vars).filter((key) => ENVIRONMENT_NAME.test(key)).map(
    (key) => [key, `\${${key}:-}`] as const,
  );
  return {
    name, transport: "stdio", command,
    args: stringArray(server.args),
    env: { ...Object.fromEntries(passedThrough), ...variables },
    blankedKeys,
  };
}

function discoverHttp(name: string, url: string, server: Record<string, unknown>): NativeMcp {
  if (server.type === "sse") return { name, transport: "http", url, unsupported: "sse", blankedKeys: [] };
  const { variables, blankedKeys } = importedVariables(stringEntries(server.headers ?? server.http_headers));
  const headers = new Map(Object.entries(variables));
  const references: Array<readonly [string, string]> = stringEntries(server.env_http_headers)
    .filter(([, variable]) => ENVIRONMENT_NAME.test(variable)).map(
    ([header, variable]) => [header, `\${${variable}:-}`] as const,
  );
  if (typeof server.bearer_token_env_var === "string" && ENVIRONMENT_NAME.test(server.bearer_token_env_var)) {
    references.unshift(["Authorization", `Bearer \${${server.bearer_token_env_var}}`]);
  }
  for (const [header, template] of references) {
    if (![...headers.keys()].some((key) => key.toLowerCase() === header.toLowerCase())) {
      headers.set(header, template);
    }
  }
  return { name, transport: "http", url, headers: Object.fromEntries(headers), blankedKeys };
}

function discoverServers(declarations: unknown): NativeMcp[] {
  return Object.entries(asRecord(declarations)).flatMap(([name, entry]) => {
    const server = asRecord(entry);
    if (server.type === "local" && Array.isArray(server.command)) {
      const [command, ...args] = server.command;
      if (typeof command !== "string" || !command || !args.every(argument => typeof argument === "string")) return [];
      return [discoverStdio(name, command, { args, env: server.environment })];
    }
    if (typeof server.command === "string" && server.command) {
      return [discoverStdio(name, server.command, server)];
    }
    const url = server.url ?? server.serverUrl ?? server.httpUrl;
    return typeof url === "string" && url ? [discoverHttp(name, url, server)] : [];
  });
}

async function readNativeMcps(file: string, projectPaths: Set<string>): Promise<NativeMcp[]> {
  try {
    const contents = await readFile(file, "utf8");
    const errors: ParseError[] = [];
    const config = asRecord(file.endsWith(".toml") ? toml.parse(contents) : parseJsonc(contents, errors, { allowTrailingComma: true }));
    if (errors.length) return [];
    const servers = discoverServers(config.mcpServers ?? config.mcp_servers ?? asRecord(config.mcp).servers);
    if (file.endsWith("/.claude.json")) {
      for (const [path, entry] of Object.entries(asRecord(config.projects))) {
        if (projectPaths.has(resolve(path))) servers.push(...discoverServers(asRecord(entry).mcpServers));
      }
    }
    return servers;
  } catch {
    return [];
  }
}

function serverIdentity(server: NativeMcp): string {
  const sortedEntries = (entries?: Record<string, string>) => Object.entries(entries ?? {}).sort();
  return JSON.stringify([
    server.name, server.transport, server.unsupported, server.command, server.args,
    sortedEntries(server.env), server.url, sortedEntries(server.headers),
  ]);
}

export async function discoverAgentMcps(options: DiscoveryOptions = {}): Promise<DiscoveredMcp[]> {
  const projectPaths = new Set((options.projectPaths ?? [process.cwd()]).map((path) => resolve(path)));
  const registeredNames = new Set((await listManagedMcps()).map((server) => server.name));
  const merged = new Map<string, DiscoveredMcp>();
  for (const manifest of Object.values(agentManifests)) {
    const paths = new Set([
      ...listUserMcpConfigPaths(manifest.id, options.home),
      ...[...projectPaths].flatMap((path) => manifest.mcpConfig.projectFiles.map((file) => join(path, file))),
    ]);
    for (const file of paths) {
      for (const server of await readNativeMcps(file, projectPaths)) {
        const identity = serverIdentity(server);
        const existing = merged.get(identity);
        if (!existing) {
          merged.set(identity, { ...server, agents: [manifest.name], alreadyAdded: registeredNames.has(server.name) });
        } else if (!existing.agents.includes(manifest.name)) {
          existing.agents.push(manifest.name);
        }
      }
    }
  }
  return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name));
}
