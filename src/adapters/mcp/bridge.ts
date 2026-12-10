import { CODEBUN_VERSION } from "../../domain/version";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { attendantTools, controlRequest, taskCallTools } from "./control";
import { btwTools } from "../../application/btw";
import {
  registerConversationTools,
  registerDelegationTools,
  registerGoalTools,
  registerMemoryAndCallTools,
  type RegisterTool,
} from "./bridge-tools";

function isToolShownTo(role: string | undefined, name: string) {
  if (role === "btw") return btwTools.includes(name);
  if (role === "call") return attendantTools.includes(name);
  if (role === "call-task") return taskCallTools.includes(name);
  return name !== "ask_principal" && name !== "ask_delegate";
}

async function forwardToControl(
  name: string,
  args: unknown,
  timeoutMs: number | undefined,
) {
  try {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(await controlRequest(name, args, timeoutMs)),
        },
      ],
    };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: String(error) }],
    };
  }
}

export async function startBridge() {
  const server = new McpServer({ name: "codebun", version: CODEBUN_VERSION });
  const register = server.tool.bind(server) as (...args: any[]) => unknown;
  const role = process.env.CODEBUN_CONTROL_ROLE;
  const tool: RegisterTool = (name, description, schema, timeoutMs) =>
    isToolShownTo(role, name) &&
    register(name, description, schema, (args: unknown) =>
      forwardToControl(name, args, timeoutMs),
    );
  registerMemoryAndCallTools(tool);
  registerGoalTools(tool);
  registerDelegationTools(tool);
  registerConversationTools(tool);
  await server.connect(new StdioServerTransport());
}
