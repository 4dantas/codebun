import type { McpSignIn } from "../../domain/mcp-registry";
import { mcpSignInState } from "../mcp/oauth/credentials";
import { t } from "../../i18n/core";
import type { EngineId, Workspace } from "../../domain/types";
import { isManagedMcpActive, listManagedMcps, listManagedSkills } from "../mcp/registry";
import { scanNativeExtensions } from "./extension-discovery";

export interface Extension {
  kind: "skill" | "agent" | "plugin" | "mcp" | "instruction";
  name: string;
  path: string;
  origin: string;
  status: string;
  signIn?: McpSignIn;
  isMcpActive?: boolean;
  description?: string;
}
export async function inventory(
  workspace: Workspace,
  engine: EngineId,
  kind?: Extension["kind"],
): Promise<Extension[]> {
  const result: Extension[] = [];
  await scanNativeExtensions(result, workspace, engine);
  const projectPath = workspace.folders.find((folder) => folder.id === workspace.activeRootId)?.path;
  for (const mcp of await listManagedMcps()) {
    result.push({
      kind: "mcp",
      name: mcp.name,
      ...(kind === "mcp" ? { isMcpActive: isManagedMcpActive(mcp, projectPath) } : {}),
      ...(kind === "mcp" && mcp.oauth ? { signIn: await mcpSignInState(mcp) } : {}),
      path: `${mcp.transport}:${mcp.command ?? mcp.url ?? ""}`,
      origin: "codebun",
      status: mcp.enabled ? t("ext.managed") : t("codex.skillDisabled"),
    });
  }
  for (const skill of await listManagedSkills()) {
    result.push({
      kind: "skill",
      name: skill.name,
      path: skill.path,
      origin: "codebun",
      status: skill.enabled ? t("ext.managed") : t("codex.skillDisabled"),
      description: skill.description,
    });
  }
  return result;
}
