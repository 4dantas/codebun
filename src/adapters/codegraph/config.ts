import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import * as toml from "@iarna/toml";
import { parse as jsonc, type ParseError } from "jsonc-parser";
import type { EngineId, SessionOptions } from "../../domain/types";
import type { McpConfigFormat } from "../engines/manifest";
import { resolveAgentMcpConfigPaths } from "../mcp/external-config";

export function hasCodegraph(servers: unknown) {
  if (!servers || typeof servers !== "object") return false;
  const isCodegraphBinary = (candidate: unknown) =>
    typeof candidate === "string" &&
    (/^codegraph(?:\.(?:exe|cmd|js|ts))?$/i.test(basename(candidate)) ||
      /^@colbymchenry\/codegraph(?:@[^/]+)?$/.test(candidate));
  return Object.entries(servers).some(([name, server]) => {
    const entry = server as { command?: unknown; args?: unknown } | null;
    return (
      /^codegraph$/i.test(name) ||
      isCodegraphBinary(entry?.command) ||
      (Array.isArray(entry?.command) && entry.command.some(isCodegraphBinary)) ||
      (Array.isArray(entry?.args) && entry.args.some(isCodegraphBinary))
    );
  });
}

async function readTextIfPresent(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function hasCodegraphInConfigFile(
  path: string,
  format: McpConfigFormat,
  roots: readonly string[],
) {
  const source = await readTextIfPresent(path);
  if (format === "toml") {
    const config = toml.parse(source) as Record<string, unknown>;
    return hasCodegraph(config.mcp_servers);
  }
  if (!source.trim()) return false;
  const errors: ParseError[] = [];
  const config = jsonc(source, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error("Cannot inspect agent MCP configuration");
  if (hasCodegraph(config?.mcpServers || config?.servers || config?.mcp?.servers)) return true;
  return roots.some((root) =>
    hasCodegraph(config?.projects?.[root]?.mcpServers),
  );
}

export async function hasUserCodegraph(
  engine: EngineId,
  options: Pick<SessionOptions, "cwd" | "originCwd" | "mcp">,
  temporaryHome?: string,
) {
  if (hasCodegraph(options.mcp)) return true;
  const roots = [...new Set([options.cwd, options.originCwd])];
  const { format, paths } = await resolveAgentMcpConfigPaths(
    engine,
    roots,
    temporaryHome,
  );
  for (const path of paths)
    if (await hasCodegraphInConfigFile(path, format, roots)) return true;
  return false;
}
