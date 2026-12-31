import { resolve } from "node:path";
import type { ManagedMcp } from "../../domain/mcp-registry";
import { isEnabledInProject } from "./project-visibility";
import { hasLiteralSecrets, storeMcpSecrets } from "./registry-secrets";
import { mcpRegistryFile, readJsonArray, withRegistryFile, writeJson } from "./registry-files";

export async function readManagedMcpRegistry(): Promise<ManagedMcp[]> {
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

function belongsToProject(server: ManagedMcp, projectPath?: string) {
  if (server.scope !== "project") return true;
  if (!projectPath || !server.projectPath) return false;
  return resolve(server.projectPath) === resolve(projectPath);
}

export function isManagedMcpActive(server: ManagedMcp, projectPath?: string): boolean {
  return isEnabledInProject(server, projectPath) && belongsToProject(server, projectPath);
}
