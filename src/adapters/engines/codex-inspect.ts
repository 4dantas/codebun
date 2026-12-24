import { t } from "../../i18n/core";
import type { NativeResource, SessionOptions } from "../../domain/types";
import { NativeRpcError, type RpcProcess } from "./rpc";

const PROBE_TIMEOUT_MS = 2000;
const METHOD_NOT_FOUND = -32601;

interface GoalBridgeClient {
  request(method: string, parameters: unknown, timeoutMs: number): Promise<{
    data?: { name: string; tools?: Record<string, unknown> }[];
    content?: unknown[];
    isError?: boolean;
  }>;
}

export async function isCodexGoalBridgeReady(rpc: GoalBridgeClient, threadId: string) {
  const servers = await rpc.request("mcpServerStatus/list", {
    threadId, serverName: "codebun", detail: "toolsAndAuthOnly",
  }, PROBE_TIMEOUT_MS);
  const tools = servers.data?.find((server) => server.name === "codebun")?.tools;
  if (!tools?.get_goal || !tools.update_goal || !tools.update_goal_steps) return false;
  try {
    const probe = await rpc.request("mcpServer/tool/call", {
      threadId, server: "codebun", tool: "get_goal", arguments: {},
    }, PROBE_TIMEOUT_MS);
    return !probe.isError && Array.isArray(probe.content);
  } catch (error) {
    return error instanceof NativeRpcError && error.code === METHOD_NOT_FOUND;
  }
}

async function inspectSkills(
  rpc: RpcProcess,
  options: SessionOptions,
): Promise<NativeResource[]> {
  const listed = await rpc.request("skills/list", {
    cwds: options.roots,
    forceReload: true,
  });
  return (listed.data || []).flatMap((directory: any) =>
    (directory.skills || []).map((skill: any) => ({
      kind: "skill",
      name: skill.name,
      path: skill.path,
      origin: directory.cwd || options.originCwd,
      status:
        skill.enabled === false
          ? t("codex.skillDisabled")
          : t("codex.skillAnnounced"),
      description: skill.shortDescription || skill.description || undefined,
      command: `$${skill.name}`,
    })),
  );
}

function pluginStatus(plugin: any) {
  if (!plugin.installed) return t("codex.pluginNotInstalled");
  return plugin.enabled ? t("codex.pluginActive") : t("codex.pluginDisabled");
}

async function inspectPlugins(
  rpc: RpcProcess,
  options: SessionOptions,
): Promise<NativeResource[]> {
  const listed = await rpc.request("plugin/list", {
    cwds: options.roots,
    forceRefetch: false,
  });
  return (listed.marketplaces || []).flatMap((market: any) =>
    (market.plugins || []).map((plugin: any) => ({
      kind: "plugin",
      name: plugin.name,
      origin: market.name,
      path: plugin.source?.path,
      status: pluginStatus(plugin),
    })),
  );
}

async function inspectMcpServers(
  rpc: RpcProcess,
  threadId: string,
): Promise<NativeResource[]> {
  const listed = await rpc.request("mcpServerStatus/list", { threadId });
  return (listed.data || []).map((server: { name: string; tools?: Record<string, unknown> }) => {
    const mcpToolCount = Object.keys(server.tools ?? {}).length;
    return {
      kind: "mcp",
      name: server.name,
      origin: "Codex",
      mcpToolCount,
      status: mcpToolCount ? t("codex.mcpTools", { count: mcpToolCount }) : t("codex.mcpConfigured"),
    };
  });
}

export async function inspectCodex(
  rpc: RpcProcess,
  options: SessionOptions,
  threadId: string,
  kind: NativeResource["kind"],
): Promise<NativeResource[]> {
  if (kind === "skill") return inspectSkills(rpc, options);
  if (kind === "plugin") return inspectPlugins(rpc, options);
  if (kind === "mcp") return inspectMcpServers(rpc, threadId);
  return [];
}
