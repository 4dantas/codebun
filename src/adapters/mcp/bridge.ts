import { registerAutopilotTools } from "./autopilot";
import { registerComputerTools } from "./computer-control";
import { registerProjectTools } from "./project-panel";
import { CODEBUN_VERSION } from "../../domain/version";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { registerMachineTools } from "./machines";
import { attendantTools, controlRequest, taskCallTools } from "./control";
import { btwTools } from "../../application/btw";
import {
  registerConversationTools,
  registerDelegationTools,
  registerGoalTools,
  registerMcpManagementTools,
  registerMemoryAndCallTools,
  type RegisterTool,
} from "./bridge-tools";
import {
  splitByExposure,
  searchDeferredTools,
  toolCallDescription,
  toolCallSchema,
  toolSearchDescription,
  toolSearchSchema,
  usesProgressiveTools,
  type BridgeToolDefinition,
} from "./tool-exposure";

function isToolShownTo(role: string | undefined, name: string) {
  if (role === "btw") return btwTools.includes(name);
  if (role === "call") return attendantTools.includes(name);
  if (role === "call-task") return taskCallTools.includes(name);
  return name !== "ask_principal" && name !== "ask_delegate" && name !== "end_call";
}

function screenshotContent(jpeg: string) {
  return { type: "image" as const, mimeType: "image/jpeg", data: jpeg };
}

async function forwardToControl(
  name: string,
  args: unknown,
  timeoutMs: number | undefined,
) {
  try {
    const response = await controlRequest(name, args, timeoutMs);
    if (name === "live_browser" && typeof response?.jpeg === "string")
      return { content: [screenshotContent(response.jpeg)] };
    if ((name === "control_computer" || name === "use_autopilot") && typeof response?.jpeg === "string") {
      const { jpeg, ...details } = response;
      return { content: [screenshotContent(jpeg), { type: "text" as const, text: JSON.stringify(details) }] };
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: String(error) }],
    };
  }
}

function failure(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

interface OptionalBridgeTools {
  hasProjectPanel?: boolean;
  hasComputerControl?: boolean;
  hasAutopilot?: boolean;
}

function collectToolsShownTo(role: string | undefined, optional: OptionalBridgeTools) {
  const tools: BridgeToolDefinition[] = [];
  const collect: RegisterTool = (name, description, schema, timeoutMs) => {
    if (isToolShownTo(role, name))
      tools.push({ name, description, schema, timeoutMs });
  };
  registerMemoryAndCallTools(collect);
  registerGoalTools(collect);
  registerDelegationTools(collect);
  registerMachineTools(collect);
  if (optional.hasProjectPanel && !role) registerProjectTools(collect);
  if (optional.hasComputerControl && !role) registerComputerTools(collect);
  if (optional.hasAutopilot && !role) registerAutopilotTools(collect);
  registerConversationTools(collect);
  registerMcpManagementTools(collect);
  return tools;
}

export function listedBridgeTools(
  role: string | undefined,
  engine: string | undefined,
  optional: OptionalBridgeTools = {},
) {
  const isProgressive = role === undefined && usesProgressiveTools(engine);
  const { direct, deferred } = splitByExposure(
    collectToolsShownTo(role, optional),
    isProgressive,
  );
  if (!deferred.length) return { direct, deferred };
  const listed: BridgeToolDefinition[] = [
      ...direct,
      { name: "tool_search", description: toolSearchDescription, schema: toolSearchSchema },
      { name: "tool_call", description: toolCallDescription, schema: toolCallSchema },
  ];
  return { direct: listed, deferred };
}

function registerToolSearchAndCall(
  register: (...args: any[]) => unknown,
  deferred: BridgeToolDefinition[],
) {
  register("tool_search", toolSearchDescription, toolSearchSchema, (args: { query: string }) => ({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(searchDeferredTools(deferred, args.query)),
      },
    ],
  }));
  register("tool_call", toolCallDescription, toolCallSchema, (args: { name: string; arguments: Record<string, unknown> }) => {
    const target = deferred.find((tool) => tool.name === args.name);
    if (!target) return failure(`Unknown tool ${args.name}. Use tool_search to find tools.`);
    const parsed = z.object(target.schema).safeParse(args.arguments);
    if (!parsed.success) return failure(`Invalid arguments for ${target.name}: ${parsed.error.message}`);
    return forwardToControl(target.name, parsed.data, target.timeoutMs);
  });
}

export async function startBridge() {
  const server = new McpServer({ name: "codebun", version: CODEBUN_VERSION });
  const register = server.tool.bind(server) as (...args: any[]) => unknown;
  const { direct, deferred } = listedBridgeTools(
    process.env.CODEBUN_CONTROL_ROLE,
    process.env.CODEBUN_CONTROL_ENGINE,
    {
      hasProjectPanel: process.env.CODEBUN_CONTROL_PROJECTS === "1",
      hasComputerControl: process.env.CODEBUN_CONTROL_COMPUTER === "1",
      hasAutopilot: process.env.CODEBUN_CONTROL_AUTOPILOT === "1",
    },
  );
  for (const tool of direct) {
    if (tool.name === "tool_search" || tool.name === "tool_call") continue;
    register(tool.name, tool.description, tool.schema, (args: unknown) =>
      forwardToControl(tool.name, args, tool.timeoutMs),
    );
  }
  if (deferred.length) registerToolSearchAndCall(register, deferred);
  await server.connect(new StdioServerTransport());
}
