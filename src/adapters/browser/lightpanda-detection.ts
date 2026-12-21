import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import * as toml from "@iarna/toml";
import { parse as jsonc } from "jsonc-parser";
import type { EngineId, SessionOptions } from "../../domain/types";
import type { McpConfigFormat } from "../engines/manifest";
import { resolveAgentMcpConfigPaths } from "../mcp/external-config";

const readTextOrEmpty = (path: string) =>
  readFile(path, "utf8").catch(() => "");

export function hasLightpanda(servers: unknown) {
  if (!servers || typeof servers !== "object") return false;
  return Object.entries(servers as Record<string, any>).some(
    ([name, server]) =>
      /^lightpanda$/i.test(name) ||
      (typeof server?.command === "string" &&
        /^lightpanda(?:-(?:x86_64|aarch64)-(?:linux|macos))?(?:\.exe)?$/i.test(
          basename(server.command),
        )),
  );
}

async function readJsonConfig(path: string): Promise<any> {
  try {
    return jsonc(await readTextOrEmpty(path)) || {};
  } catch {
    return {};
  }
}

async function hasLightpandaInConfigFile(
  path: string,
  format: McpConfigFormat,
  roots: readonly string[],
) {
  if (format === "toml") {
    try {
      const config = toml.parse(await readTextOrEmpty(path)) as Record<
        string,
        unknown
      >;
      return hasLightpanda(config.mcp_servers);
    } catch {
      return false;
    }
  }
  const config = await readJsonConfig(path);
  if (hasLightpanda(config.mcpServers || config.servers || config.mcp?.servers)) return true;
  return roots.some((root) =>
    hasLightpanda(config.projects?.[root]?.mcpServers),
  );
}

export async function hasUserLightpanda(
  engine: EngineId,
  options: Pick<SessionOptions, "cwd" | "originCwd" | "mcp">,
  customHome?: string,
) {
  if (hasLightpanda(options.mcp)) return true;
  const roots = [...new Set([options.cwd, options.originCwd])];
  const { format, paths } = await resolveAgentMcpConfigPaths(
    engine,
    roots,
    customHome,
  );
  for (const path of paths)
    if (await hasLightpandaInConfigFile(path, format, roots)) return true;
  return false;
}
