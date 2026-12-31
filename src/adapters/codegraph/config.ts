import { basename } from "node:path";
import { createUserMcpDetector } from "../mcp/external-config";

export function hasCodegraph(servers: unknown) {
  if (!servers || typeof servers !== "object") return false;
  const isCodegraphBinary = (candidate: unknown) =>
    typeof candidate === "string" &&
    (/^codegraph(?:\.(?:exe|cmd|js|ts))?$/i.test(basename(candidate)) ||
      /^@colbymchenry\/codegraph(?:@[^/]+)?$/.test(candidate));
  return Object.entries(servers).some(([name, server]) => {
    const entry = server as { command?: unknown; args?: unknown } | null;
    return (
      /^codegraph$/i.test(name) ||
      isCodegraphBinary(entry?.command) ||
      (Array.isArray(entry?.command) && entry.command.some(isCodegraphBinary)) ||
      (Array.isArray(entry?.args) && entry.args.some(isCodegraphBinary))
    );
  });
}

export const hasUserCodegraph = createUserMcpDetector(hasCodegraph, "strict");
