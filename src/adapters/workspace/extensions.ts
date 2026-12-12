import { t } from "../../i18n/core";
import type { EngineId, Workspace } from "../../domain/types";
import { listManagedMcps, listManagedSkills } from "../mcp/registry";
import { scanNativeExtensions } from "./extension-discovery";

export interface Extension {
  kind: "skill" | "agent" | "plugin" | "mcp" | "instruction";
  name: string;
  path: string;
  origin: string;
  status: string;
  description?: string;
}
export async function inventory(
  workspace: Workspace,
  engine: EngineId,
): Promise<Extension[]> {
  const result: Extension[] = [];
  await scanNativeExtensions(result, workspace, engine);
  for (const mcp of await listManagedMcps()) {
    result.push({
      kind: "mcp",
      name: mcp.name,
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
