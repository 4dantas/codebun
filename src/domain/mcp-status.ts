import type { NativeResource } from "./types";

export type McpSessionState = "connected" | "tools" | "pending" | "failed" | "needs-auth" | "disabled" | "unknown" | "reload";

export function mcpSessionState(resource?: Pick<NativeResource, "status" | "mcpToolCount">): McpSessionState {
  switch (resource?.status) {
    case "connected":
    case "pending":
    case "failed":
    case "needs-auth":
    case "disabled":
      return resource.status;
    default:
      return resource?.mcpToolCount ? "tools" : "unknown";
  }
}
