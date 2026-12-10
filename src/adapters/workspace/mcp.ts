import { t } from "../../i18n/core";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import type { Workspace, PortableMcp } from "../../domain/types";
export async function loadMcpSources(
  paths: string[],
  workspace: Workspace,
  executionRoot: string,
  originRoot = executionRoot,
): Promise<Record<string, PortableMcp>> {
  const servers: Record<string, PortableMcp> = {};
  const expand = workspaceVariableExpander(
    workspace,
    executionRoot,
    originRoot,
  );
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
      if (name === "codebun" || servers[name])
        throw new Error(t("mcp.reservedName", { name }));
      if (!/^[A-Za-z0-9_-]+$/.test(name))
        throw new Error(t("mcp.unsupportedName", { name }));
      servers[name] = parseMcpServer(name, serverConfig, executionRoot, expand);
    }
  }
  return servers;
}

type ExpandVariable = (input: string) => string;

function workspaceVariableExpander(
  workspace: Workspace,
  executionRoot: string,
  originRoot: string,
): ExpandVariable {
  return (input: string) => {
    return input.replace(/\$\{([^}]+)\}/g, (_, variable: string) => {
      if (variable === "workspaceFolder") return executionRoot;
      if (variable.startsWith("workspaceFolder:")) {
        const roots = workspace.folders.filter(
          (folder) => folder.name === variable.slice(16),
        );
        if (roots.length !== 1)
          throw new Error(t("mcp.folderAmbiguous", { variable }));
        return roots[0]!.path === originRoot ? executionRoot : roots[0]!.path;
      }
      if (variable.startsWith("env:")) {
        const name = variable.slice(4);
        const environmentValue = process.env[name];
        if (environmentValue === undefined)
          throw new Error(t("mcp.envMissing", { name }));
        return environmentValue;
      }
      throw new Error(t("mcp.ideVariable", { variable }));
    });
  };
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
  if (
    serverConfig.cwd &&
    resolve(executionRoot, expand(serverConfig.cwd)) !== executionRoot
  )
    throw new Error(t("mcp.otherCwd", { name }));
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
    const url = expand(serverConfig.url);
    if (!["http:", "https:"].includes(new URL(url).protocol))
      throw new Error(t("mcp.urlProtocol"));
    return {
      type: "http",
      url,
      headers: expandStringMap(serverConfig.headers, expand),
    };
  } else throw new Error(t("mcp.transport", { name }));
}
