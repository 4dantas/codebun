import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { EngineId } from "../../domain/types";
import { listUserMcpConfigPaths, type McpConfigFormat, agentManifest } from "../engines/manifest";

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
