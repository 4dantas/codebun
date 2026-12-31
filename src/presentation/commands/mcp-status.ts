import type { McpSessionState } from "../../domain/mcp-status";
import { t, type CoreKey } from "../../i18n/core";

const statusLabels = {
  connected: "mcp.connected",
  tools: "mcp.toolsAvailable",
  pending: "mcp.connecting",
  failed: "mcp.connectionFailed",
  "needs-auth": "mcp.loginRequired",
  disabled: "mcp.disabled",
  unknown: "mcp.unconfirmed",
  reload: "mcp.reloadPending",
} as const satisfies Record<McpSessionState, CoreKey>;

export function mcpStatusLabel(state: McpSessionState) {
  return t(statusLabels[state]);
}
