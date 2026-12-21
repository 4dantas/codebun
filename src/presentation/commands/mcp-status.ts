import type { McpSessionState } from "../../domain/mcp-status";
import { t } from "../../i18n/core";

export function mcpStatusLabel(state: McpSessionState) {
  switch (state) {
    case "connected": return t("mcp.connected");
    case "tools": return t("mcp.toolsAvailable");
    case "pending": return t("mcp.connecting");
    case "failed": return t("mcp.connectionFailed");
    case "needs-auth": return t("mcp.loginRequired");
    case "disabled": return t("mcp.disabled");
    case "unknown": return t("mcp.unconfirmed");
    case "reload": return t("mcp.reloadPending");
  }
}
