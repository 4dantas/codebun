import type { ExternalTargetId, ExternalTargetStatus } from "../../domain/mcp-registry";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as toml from "@iarna/toml";
import { parse as parseJsonc } from "jsonc-parser";
import { engines, isBuiltinEngine, type EngineId } from "../../domain/types";
import { t } from "../../i18n/core";
import { listUserMcpConfigPaths, type McpConfigFormat, agentManifest } from "../engines/manifest";
import { DEFAULT_FILE_MODE, writeAtomic } from "./write-atomic";

export interface ProxyInvocation {
  command: string;
  args: string[];
}

const PROXY_KEY = "codebun-proxy";

const externalTargetPosition: Record<ExternalTargetId, number> = {
  claude: 0,
  codex: 1,
  antigravity: 2,
  cursor: 3,
};
const externalTargetIds = [...engines].sort(
  (left, right) => externalTargetPosition[left] - externalTargetPosition[right],
);

async function pathExists(path: string): Promise<boolean> {
  return !!(await stat(path).catch(() => null));
}

async function listProjectDirectories(workingDirectory: string) {
  const directories: string[] = [];
  let current = resolve(workingDirectory);
  while (true) {
    directories.push(current);
    if (await pathExists(join(current, ".git"))) return directories;
    const parent = dirname(current);
    if (parent === current) return [resolve(workingDirectory)];
    current = parent;
  }
}

export async function resolveAgentMcpConfigPaths(
  engine: EngineId,
  roots: readonly string[],
  customHome?: string,
): Promise<{ format: McpConfigFormat; paths: string[] }> {
  const { mcpConfig } = agentManifest(engine);
  const userPaths = listUserMcpConfigPaths(engine, customHome);
  const searchRoots = mcpConfig.hasAncestorProjectConfigs
    ? [
        ...new Set(
          (await Promise.all(roots.map(listProjectDirectories))).flat(),
        ),
      ]
    : roots;
  const projectPaths = searchRoots.flatMap((root) =>
    mcpConfig.projectFiles.map((file) => join(root, file)),
  );
  return {
    format: mcpConfig.format,
    paths: [...userPaths, ...projectPaths],
  };
}

async function resolveTargetConfig(
  id: ExternalTargetId,
  home: string,
): Promise<{ path: string; format: McpConfigFormat; detected: boolean }> {
  const manifest = isBuiltinEngine(id) ? agentManifest(id) : undefined;
  if (!manifest)
    throw new Error(t("proxy.targetUnknown", { target: String(id) }));
  const { configDirectory, mcpConfig } = manifest;
  const defaultPath = join(home, mcpConfig.writableHomeFiles[0]!);
  for (const relativeFile of mcpConfig.writableHomeFiles) {
    const candidatePath = join(home, relativeFile);
    if (await pathExists(candidatePath))
      return { path: candidatePath, format: mcpConfig.format, detected: true };
    const parentDirectory = dirname(relativeFile);
    if (
      parentDirectory !== "." &&
      parentDirectory !== configDirectory &&
      (await pathExists(join(home, parentDirectory)))
    )
      return { path: candidatePath, format: mcpConfig.format, detected: true };
  }
  return {
    path: defaultPath,
    format: mcpConfig.format,
    detected: await pathExists(join(home, configDirectory)),
  };
}

async function readConfigObject(
  path: string,
  format: McpConfigFormat,
): Promise<Record<string, any>> {
  const raw = await readFile(path, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  if (!raw.trim()) return {};
  if (format === "toml") {
    return toml.parse(raw) as Record<string, any>;
  }
  const parsed = parseJsonc(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, any>;
}

const serverTableKey = (format: McpConfigFormat) =>
  format === "toml" ? "mcp_servers" : "mcpServers";

const serializeConfig = (config: Record<string, any>, format: McpConfigFormat) =>
  format === "toml"
    ? toml.stringify(config as toml.JsonMap)
    : JSON.stringify(config, null, 2) + "\n";

function readProxyEntry(config: Record<string, any>, format: McpConfigFormat) {
  const table = config[serverTableKey(format)];
  if (!table || typeof table !== "object") return undefined;
  return (table as Record<string, any>)[PROXY_KEY];
}

export async function inspectExternalTarget(
  id: ExternalTargetId,
  homeDir = homedir(),
): Promise<ExternalTargetStatus> {
  const target = await resolveTargetConfig(id, homeDir);
  let connected = false;
  let command: string | undefined;
  let error: string | undefined;
  if (await pathExists(target.path)) {
    try {
      const config = await readConfigObject(target.path, target.format);
      const proxyEntry = readProxyEntry(config, target.format);
      if (
        proxyEntry &&
        typeof proxyEntry === "object" &&
        typeof proxyEntry.command === "string"
      ) {
        connected = true;
        command = [
          proxyEntry.command,
          ...(Array.isArray(proxyEntry.args) ? proxyEntry.args : []),
        ].join(" ");
      }
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
  }
  return {
    id,
    name: agentManifest(id).cliName,
    configPath: target.path,
    detected: target.detected,
    connected,
    ...(command ? { command } : {}),
    ...(error ? { error } : {}),
  };
}

export async function listExternalTargets(
  homeDir = homedir(),
): Promise<ExternalTargetStatus[]> {
  return Promise.all(
    externalTargetIds.map((id) => inspectExternalTarget(id, homeDir)),
  );
}

export function buildProxySnippet(invocation: ProxyInvocation): string {
  const proxyEntry = {
    mcpServers: {
      [PROXY_KEY]: {
        command: invocation.command,
        args: [...invocation.args, "mcp-proxy"],
      },
    },
  };
  return JSON.stringify(proxyEntry, null, 2);
}

export async function connectExternalTarget(
  id: ExternalTargetId,
  invocation: ProxyInvocation,
  homeDir = homedir(),
): Promise<ExternalTargetStatus> {
  const target = await resolveTargetConfig(id, homeDir);
  const config = await readConfigObject(target.path, target.format);
  const tableKey = serverTableKey(target.format);
  const table = config[tableKey];
  config[tableKey] = {
    ...(table && typeof table === "object" && !Array.isArray(table)
      ? table
      : {}),
    [PROXY_KEY]: {
      command: invocation.command,
      args: [...invocation.args, "mcp-proxy"],
    },
  };
  await writeAtomic(target.path, serializeConfig(config, target.format), DEFAULT_FILE_MODE);
  return inspectExternalTarget(id, homeDir);
}

export async function disconnectExternalTarget(
  id: ExternalTargetId,
  homeDir = homedir(),
): Promise<ExternalTargetStatus> {
  const target = await resolveTargetConfig(id, homeDir);
  if (await pathExists(target.path)) {
    const config = await readConfigObject(target.path, target.format);
    const table = config[serverTableKey(target.format)];
    if (table && typeof table === "object") {
      delete (table as Record<string, unknown>)[PROXY_KEY];
      await writeAtomic(target.path, serializeConfig(config, target.format), DEFAULT_FILE_MODE);
    }
  }
  return inspectExternalTarget(id, homeDir);
}
