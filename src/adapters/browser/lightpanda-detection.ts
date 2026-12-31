import { basename } from "node:path";
import { createUserMcpDetector } from "../mcp/external-config";

export function hasLightpanda(servers: unknown) {
  if (!servers || typeof servers !== "object") return false;
  return Object.entries(servers).some(([name, server]) => {
    const entry = server as { command?: unknown } | null;
    return (
      /^lightpanda$/i.test(name) ||
      (typeof entry?.command === "string" &&
        /^lightpanda(?:-(?:x86_64|aarch64)-(?:linux|macos))?(?:\.exe)?$/i.test(
          basename(entry.command),
        ))
    );
  });
}

export const hasUserLightpanda = createUserMcpDetector(hasLightpanda, "best-effort");
