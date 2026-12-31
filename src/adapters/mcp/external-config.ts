import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as toml from "@iarna/toml";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { EngineId, SessionOptions } from "../../domain/types";
import { listUserMcpConfigPaths, type McpConfigFormat, agentManifest } from "../engines/manifest";

type ConfigReadPolicy = "strict" | "best-effort";

interface JsonMcpConfig {
  mcpServers?: unknown;
  servers?: unknown;
  mcp?: { servers?: unknown };
  projects?: Record<string, { mcpServers?: unknown }>;
}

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

function parseJsonMcpConfig(source: string, policy: ConfigReadPolicy): JsonMcpConfig {
  if (policy === "best-effort") return parseJsonc(source) || {};
  const errors: ParseError[] = [];
  const config = parseJsonc(source, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error("Cannot inspect agent MCP configuration");
  return config ?? {};
}

async function readMcpServerGroups(
  path: string,
  format: McpConfigFormat,
  roots: readonly string[],
  policy: ConfigReadPolicy,
): Promise<unknown[]> {
  try {
    const source = await readFile(path, "utf8");
    if (!source.trim()) return [];
    if (format === "toml") return [toml.parse(source).mcp_servers];
    const config = parseJsonMcpConfig(source, policy);
    return [
      config.mcpServers || config.servers || config.mcp?.servers,
      ...roots.map((root) => config.projects?.[root]?.mcpServers),
    ];
  } catch (error) {
    if (policy === "best-effort" || (error as NodeJS.ErrnoException).code === "ENOENT")
      return [];
    throw error;
  }
}

export function createUserMcpDetector(
  hasServer: (servers: unknown) => boolean,
  policy: ConfigReadPolicy,
) {
  return async function hasUserMcpServer(
    engine: EngineId,
    options: Pick<SessionOptions, "cwd" | "originCwd" | "mcp">,
    customHome?: string,
  ) {
    if (hasServer(options.mcp)) return true;
    const roots = [...new Set([options.cwd, options.originCwd])];
    const { format, paths } = await resolveAgentMcpConfigPaths(engine, roots, customHome);
    for (const path of paths) {
      const groups = await readMcpServerGroups(path, format, roots, policy);
      if (groups.some(hasServer)) return true;
    }
    return false;
  };
}
