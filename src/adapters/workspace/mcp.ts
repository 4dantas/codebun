import type { McpSourceOptions } from "../../ports/session-context";
import { t } from "../../i18n/core";
import { readFile } from "node:fs/promises";
import { parse, type ParseError } from "jsonc-parser";
import type { Workspace, PortableMcp } from "../../domain/types";
import { expandMcpReferences } from "../mcp/environment-references";
import { missingMcpVariablesWarning } from "../mcp/registry-resolution";
import { parseMcpServer, type ExpandVariable } from "./mcp-server-config";

interface ExpansionRoots {
  workspace: Workspace;
  executionRoot: string;
  originRoot: string;
}

async function readDeclaredServers(source: string) {
  const errors: ParseError[] = [];
  const sourceConfig = parse(await readFile(source, "utf8"), errors, {
    allowTrailingComma: true,
  });
  if (errors.length) throw new Error(t("mcp.invalidJsonc", { source }));
  const declaredServers = sourceConfig?.mcpServers || sourceConfig?.servers;
  if (!declaredServers || typeof declaredServers !== "object")
    throw new Error(t("mcp.noServers"));
  return Object.entries(declaredServers) as [string, any][];
}

function reserveServerName(name: string, names: Set<string>) {
  if (name === "codebun" || names.has(name))
    throw new Error(t("mcp.reservedName", { name }));
  if (!/^[A-Za-z0-9_-]+$/.test(name))
    throw new Error(t("mcp.unsupportedName", { name }));
  names.add(name);
}

function expandServer(name: string, serverConfig: unknown, roots: ExpansionRoots) {
  const { workspace, executionRoot, originRoot } = roots;
  const expandOther = (variable: string) => expandWorkspaceVariable(variable, workspace, executionRoot, originRoot);
  const missingVariables = new Set<string>();
  const expand: ExpandVariable = (template, validate) => {
    const missingFromTemplate = new Set<string>();
    const expanded = expandMcpReferences(template, {
      workspaceFolder: executionRoot,
      missingVariables: missingFromTemplate,
      expandOther,
    });
    for (const variable of missingFromTemplate) missingVariables.add(variable);
    if (!missingFromTemplate.size) validate?.(expanded);
    return expanded;
  };
  const config = parseMcpServer(name, serverConfig, executionRoot, expand);
  return { config, missingVariables: [...missingVariables] };
}

export async function loadMcpSources(
  paths: string[],
  workspace: Workspace,
  executionRoot: string,
  { originRoot = executionRoot, onWarning }: McpSourceOptions = {},
): Promise<Record<string, PortableMcp>> {
  const servers = new Map<string, PortableMcp>();
  const names = new Set<string>();
  for (const source of paths) {
    for (const [name, serverConfig] of await readDeclaredServers(source)) {
      reserveServerName(name, names);
      const { config, missingVariables } = expandServer(name, serverConfig, { workspace, executionRoot, originRoot });
      if (missingVariables.length) onWarning?.(missingMcpVariablesWarning(name, missingVariables));
      else servers.set(name, config);
    }
  }
  return Object.fromEntries(servers);
}

function expandWorkspaceVariable(
  variable: string,
  workspace: Workspace,
  executionRoot: string,
  originRoot: string,
): string {
  const folderPrefix = "workspaceFolder:";
  if (!variable.startsWith(folderPrefix)) throw new Error(t("mcp.ideVariable", { variable }));
  const folders = workspace.folders.filter((folder) => folder.name === variable.slice(folderPrefix.length));
  if (folders.length !== 1) throw new Error(t("mcp.folderAmbiguous", { variable }));
  const path = folders[0]!.path;
  return path === originRoot ? executionRoot : path;
}
