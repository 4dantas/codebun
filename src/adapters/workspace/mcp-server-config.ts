import { resolve } from "node:path";
import type { PortableMcp } from "../../domain/types";
import { t } from "../../i18n/core";

export type ExpandVariable = (input: string, validate?: (expanded: string) => void) => string;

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

function parseStdioServer(name: string, serverConfig: any, expand: ExpandVariable): PortableMcp {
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
}

function parseHttpServer(serverConfig: any, expand: ExpandVariable): PortableMcp {
  const url = expand(serverConfig.url, (expandedUrl) => {
    if (!["http:", "https:"].includes(new URL(expandedUrl).protocol))
      throw new Error(t("mcp.urlProtocol"));
  });
  return {
    type: "http",
    url,
    headers: expandStringMap(serverConfig.headers, expand),
  };
}

const isHttpServer = (serverConfig: any) =>
  typeof serverConfig.url === "string" &&
  [undefined, "http", "streamable-http"].includes(serverConfig.type);

export function parseMcpServer(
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
  if (typeof serverConfig.command === "string") return parseStdioServer(name, serverConfig, expand);
  if (isHttpServer(serverConfig)) return parseHttpServer(serverConfig, expand);
  throw new Error(t("mcp.transport", { name }));
}
