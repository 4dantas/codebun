import { t } from "../../i18n/core";
import type { AgentUsage, NativeResource } from "../../domain/types";
import { isNativeAcpEngine } from "../../domain/types";
import { usageResult } from "./usage";
import { agentManifest } from "./manifest";
import type { AcpSessionState } from "./acp-state";
import type { AcpAgent } from "./acp";

export function inspectAcp(
  acpState: AcpSessionState,
  agentName: string,
  kind: NativeResource["kind"],
): NativeResource[] {
  const origin = `${agentName} ACP`;
  if (kind === "mcp")
    return acpState.mcpServers.map((server) => ({
      kind,
      name: server.name,
      origin,
      status: server.type === "http" ? server.url : server.command,
    }));
  if (kind === "agent")
    return acpState.agents.map((agent) => ({
      kind,
      name: String(agent.name || agent.id),
      origin,
      status: String(
        agent.description || agent.status || t("adapter.commandAnnounced"),
      ),
    }));
  if (kind === "command")
    return acpState.commands.map((command) => ({
      kind,
      name: command.name,
      origin,
      status: t("adapter.commandAnnounced"),
      command: `/${command.name}`,
    }));
  return [];
}

const isTokenCount = (count: number | undefined): count is number =>
  count !== undefined && Number.isFinite(count) && count >= 0;

export function acpSessionUsage(agent: AcpAgent, state: AcpSessionState) {
  if (!isNativeAcpEngine(agent.engine)) return agent.readUsage;
  return async (): Promise<AgentUsage> => {
    const source = agentManifest(agent.engine).name + " · ACP";
    const session = state.contextUsage;
    const used = session?.contextTokens;
    const size = session?.contextWindow;
    if (!isTokenCount(used) || !size || !isTokenCount(size))
      return usageResult(agent.engine, [], source);
    const summary = t("usage.acpContext", { used: String(used), size: String(size) });
    return { ...usageResult(agent.engine, [], source, summary), status: "available", session };
  };
}
