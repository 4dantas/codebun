import { t } from "../../i18n/core";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import type { Workspace, PortableMcp } from "../../domain/types";
import type { McpWarning } from "../../domain/mcp-registry";
import { expandMcpReferences } from "../mcp/environment-references";
import { missingMcpVariablesWarning } from "../mcp/registry-resolution";
export async function loadMcpSources(
  paths: string[],
  workspace: Workspace,
  executionRoot: string,
  originRoot = executionRoot,
  onWarning?: (warning: McpWarning) => void,
): Promise<Record<string, PortableMcp>> {
  const servers = new Map<string, PortableMcp>();
  const names = new Set<string>();
  const expandOther = (variable: string) => expandWorkspaceVariable(variable, workspace, executionRoot, originRoot);
  for (const source of paths) {
    const errors: ParseError[] = [];
    const sourceConfig = parse(await readFile(source, "utf8"), errors, {
      allowTrailingComma: true,
    });
    if (errors.length) throw new Error(t("mcp.invalidJsonc", { source }));
    const declaredServers = sourceConfig?.mcpServers || sourceConfig?.servers;
    if (!declaredServers || typeof declaredServers !== "object")
      throw new Error(t("mcp.noServers"));
    for (const [name, serverConfig] of Object.entries(declaredServers) as [
      string,
      any,
    ][]) {
      if (name === "codebun" || names.has(name))
        throw new Error(t("mcp.reservedName", { name }));
      if (!/^[A-Za-z0-9_-]+$/.test(name))
        throw new Error(t("mcp.unsupportedName", { name }));
      names.add(name);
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
      if (missingVariables.size) onWarning?.(missingMcpVariablesWarning(name, [...missingVariables]));
      else servers.set(name, config);
    }
  }
  return Object.fromEntries(servers);
}

type ExpandVariable = (input: string, validate?: (expanded: string) => void) => string;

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

function expandStringMap(
  mapping: unknown,
  expand: ExpandVariable,
): Record<string, string> {
  if (mapping === undefined) return {};
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping))
    throw new Error(t("mcp.invalidMap"));
  return Object.fromEntries(
    Object.entries(mapping).map(([key, template]) => {
      if (typeof template !== "string")
        throw new Error(t("mcp.invalidValue", { key }));
      return [key, expand(template)];
    }),
  );
}

function parseMcpServer(
  name: string,
  serverConfig: any,
  executionRoot: string,
  expand: ExpandVariable,
): PortableMcp {
  if (!serverConfig || typeof serverConfig !== "object")
    throw new Error(t("mcp.invalidServer", { name }));
  if (serverConfig.cwd) {
    expand(serverConfig.cwd, (cwd) => {
      if (resolve(executionRoot, cwd) !== executionRoot) throw new Error(t("mcp.otherCwd", { name }));
    });
  }
  if (typeof serverConfig.command === "string") {
    if (serverConfig.args && !Array.isArray(serverConfig.args))
      throw new Error(t("mcp.invalidArgs", { name }));
    const commandArguments = (serverConfig.args || []).map(
      (argument: unknown) => {
        if (typeof argument !== "string")
          throw new Error(t("mcp.invalidArg", { name }));
        return expand(argument);
      },
    );
    return {
      type: "stdio",
      command: expand(serverConfig.command),
      args: commandArguments,
      env: expandStringMap(serverConfig.env, expand),
    };
  } else if (
    typeof serverConfig.url === "string" &&
    [undefined, "http", "streamable-http"].includes(serverConfig.type)
  ) {
    const url = expand(serverConfig.url, (expandedUrl) => {
      if (!["http:", "https:"].includes(new URL(expandedUrl).protocol))
        throw new Error(t("mcp.urlProtocol"));
    });
    return {
      type: "http",
      url,
      headers: expandStringMap(serverConfig.headers, expand),
    };
  } else throw new Error(t("mcp.transport", { name }));
}
