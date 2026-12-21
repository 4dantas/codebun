import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { enginesWithProgressiveTools, isEngine, providerEngine } from "../../domain/types";

export interface BridgeToolDefinition {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  timeoutMs?: number;
}

export const DIRECT_TOOL_NAMES: readonly string[] = [
  "spawn_agent",
  "wait_agent",
  "list_agents",
  "send_message",
  "review_changes",
  "apply_changes",
  "interrupt_agent",
  "get_goal",
  "update_goal",
  "update_goal_steps",
  "exit_plan_mode",
  "ask_principal",
  "ask_delegate",
  "ask_user",
];
const MAX_SEARCH_RESULTS = 10;
const MAX_SEARCH_RESPONSE_BYTES = 8 * 1024;

export const toolSearchSchema = { query: z.string().trim().min(1) };
export const toolCallSchema = {
  name: z.string().trim().min(1),
  arguments: z.record(z.unknown()).default({}),
};
export const toolSearchDescription =
  "Find more CodeBun tools by name or description (memory, history, context, skills, side panel, model profiles and others). Returns up to 10 matches with name, description and input schema; run one with tool_call.";
export const toolCallDescription =
  "Run a CodeBun tool found with tool_search. Pass its exact name and its arguments object; arguments are checked against the tool's schema.";

export function usesProgressiveTools(engine: string | undefined) {
  return !!engine && isEngine(engine) && enginesWithProgressiveTools.includes(providerEngine(engine));
}

export function splitByExposure(
  tools: BridgeToolDefinition[],
  isProgressive: boolean,
) {
  if (!isProgressive) return { direct: tools, deferred: [] };
  return {
    direct: tools.filter((tool) => DIRECT_TOOL_NAMES.includes(tool.name)),
    deferred: tools.filter((tool) => !DIRECT_TOOL_NAMES.includes(tool.name)),
  };
}

export function describeToolForSearch(tool: BridgeToolDefinition) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: zodToJsonSchema(z.object(tool.schema), {
      $refStrategy: "none",
    }),
  };
}

export function searchDeferredTools(
  deferred: BridgeToolDefinition[],
  query: string,
) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = deferred
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const haystack = `${name} ${tool.description.toLowerCase()}`;
      const score = words.reduce(
        (total, word) =>
          total + (name.includes(word) ? 2 : haystack.includes(word) ? 1 : 0),
        0,
      );
      return { tool, score };
    })
    .filter((match) => match.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_SEARCH_RESULTS)
    .map((match) => describeToolForSearch(match.tool));
  while (
    matches.length > 1 &&
    Buffer.byteLength(JSON.stringify(matches)) > MAX_SEARCH_RESPONSE_BYTES
  )
    matches.pop();
  return matches;
}

export function listedToolsBytes(tools: BridgeToolDefinition[]) {
  return Buffer.byteLength(JSON.stringify(tools.map(describeToolForSearch)));
}
