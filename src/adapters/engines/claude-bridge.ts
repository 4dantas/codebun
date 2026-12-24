import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { CODEBUN_SERVER } from "../../domain/mcp-tool-presentation";

function supportsGoalRead(initialization: object) {
  if (!("capabilities" in initialization)) return false;
  const capabilities = initialization.capabilities;
  return Array.isArray(capabilities) &&
    capabilities.includes("mcp_call_check_permissions_v1") &&
    capabilities.includes("mcp_call_result_not_for_model_v1");
}

export async function isClaudeGoalBridgeReady(
  stream: Pick<Query, "mcpServerStatus">,
  initialization: object,
): Promise<boolean> {
  const servers = await stream.mcpServerStatus();
  const bridge = servers.find((server) => server.name === CODEBUN_SERVER);
  if (bridge?.status !== "connected") return false;
  if (!supportsGoalRead(initialization) ||
      !("request" in stream) || typeof stream.request !== "function") return true;
  const reply = await stream.request({
    subtype: "mcp_call",
    tool: `mcp__${CODEBUN_SERVER}__get_goal`,
    arguments: {},
    check_permissions: true,
    result_not_for_model: true,
  });
  return reply?.subtype === "success" && !reply.response?.isError &&
    Array.isArray(reply.response?.content);
}
