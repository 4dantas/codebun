import { t, type CoreKey } from "../i18n/core";
import type { ToolKind } from "./types";

export const CODEBUN_SERVER = "codebun";
const MAX_TARGET_LENGTH = 160;

type ToolArguments = Record<string, unknown> | undefined;

const targetArguments: Record<string, readonly string[]> = {
  spawn_agent: ["name", "prompt"],
  wait_agent: ["task_id"],
  interrupt_agent: ["task_id"],
  review_changes: ["task_id"],
  apply_changes: ["task_id"],
  send_message: ["target"],
  remember: ["summary"],
  recall: ["query"],
  forget: ["id"],
  search_history: ["query"],
  live_browser: ["type"],
  run_project_command: ["command_id"],
  start_project_container: ["container_id"],
  show_in_panel: ["url", "path"],
  draw_on_whiteboard: ["request"],
  read_skill: ["name"],
  get_machine_status: ["machine_id"],
  get_machine_capabilities: ["machine_id"],
  get_machine_tasks: ["machine_id"],
  get_remote_task_result: ["task_id"],
  ask_principal: ["message"],
  ask_delegate: ["message"],
  ask_user: ["title"],
  use_secret: ["label"],
  request_secret: ["label"],
  update_mcp_server: ["name"],
  propose_model_profile: ["family"],
  update_goal: ["status"],
  tool_search: ["query"],
};

const computerTool = "control_computer";
const autopilotTool = "use_autopilot";
const computerStepTargets: Record<string, string> = {
  screenshot: "purpose",
  click: "target",
  drag: "target",
  scroll: "target",
  text: "purpose",
  key: "keys",
  point: "target",
  wait: "",
  release: "",
};

const autopilotStepTargets = {
  ...computerStepTargets,
  open: "url",
  run: "purpose",
  copyProject: "purpose",
  saveFile: "path",
  askPerson: "purpose",
};

const agentTargetTools: ReadonlySet<string> = new Set([
  "wait_agent",
  "interrupt_agent",
  "review_changes",
  "apply_changes",
  "send_message",
  "get_remote_task_result",
]);

const dispatchTool = "tool_call";

export const codebunToolNames = [
  "spawn_agent",
  "wait_agent",
  "send_message",
  "review_changes",
  "apply_changes",
  "list_agents",
  "list_project_commands",
  "run_project_command",
  "list_project_containers",
  "start_project_container",
  "list_machines",
  "get_machine_status",
  "get_machine_capabilities",
  "get_machine_tasks",
  "get_remote_task_result",
  "interrupt_agent",
  "get_goal",
  "update_goal",
  "update_goal_steps",
  "remember",
  "recall",
  "forget",
  "search_history",
  "get_context",
  "live_browser",
  "control_computer",
  "use_autopilot",
  "show_in_panel",
  "draw_on_whiteboard",
  "get_diagnostics",
  "get_editor_state",
  "list_skills",
  "read_skill",
  "propose_model_profile",
  "exit_plan_mode",
  "ask_principal",
  "end_call",
  "ask_delegate",
  "ask_user",
  "request_secret",
  "use_secret",
  "update_mcp_server",
  "tool_search",
] as const;

export interface McpToolName {
  server: string;
  tool: string;
}

export interface McpToolPresentation {
  isGoalControl?: boolean;
  kind: ToolKind;
  title: string;
  progress?: string;
  target?: string;
  targetIsAgent?: boolean;
  server: string;
}

const providerPrefix = /^(?:mcp__|mcp[_:.]|functions[.:/])/i;
const singleUnderscorePrefix = /^mcp_(?!_)/i;
const separator = /^(.+?)(?:__|[.:/])(.+)$/;
const codebunPrefixed = new RegExp(
  `^${CODEBUN_SERVER}[-_.:/]+(${[...codebunToolNames, dispatchTool].join("|")})$`,
  "i",
);

export function parseMcpToolName(
  rawName: string,
  knownServers: readonly string[] = [],
): McpToolName | undefined {
  const name = rawName.trim();
  const withoutNamespace = name.replace(/^functions\./i, "");
  const qualifiedName = providerPrefix.test(withoutNamespace) ? withoutNamespace : name;
  const unprefixed = qualifiedName.replace(providerPrefix, "");
  const codebun = codebunPrefixed.exec(unprefixed);
  if (codebun) return { server: CODEBUN_SERVER, tool: codebun[1]!.toLowerCase() };
  if (singleUnderscorePrefix.test(qualifiedName))
    return parseSingleUnderscoreName(unprefixed, knownServers);
  if (unprefixed === qualifiedName) return undefined;
  const parts = separator.exec(unprefixed);
  return parts ? { server: parts[1]!, tool: parts[2]! } : undefined;
}

function parseSingleUnderscoreName(
  name: string,
  knownServers: readonly string[],
): McpToolName | undefined {
  let server = "";
  for (const knownServer of [CODEBUN_SERVER, ...knownServers])
    if (knownServer.length > server.length && name.startsWith(`${knownServer}_`))
      server = knownServer;
  if (!server) {
    const explicitParts = separator.exec(name);
    if (explicitParts) return { server: explicitParts[1]!, tool: explicitParts[2]! };
  }
  server ||= name.split("_", 1)[0] ?? "";
  const tool = name.slice(server.length + 1).replace(/^_/, "");
  return server && tool ? { server, tool } : undefined;
}

export function humanizeToolName(tool: string): string {
  const words = tool.replace(/[_\-.]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function describeComputerStep(tool: string, args: ToolArguments) {
  const step = typeof args?.type === "string" ? args.type : "";
  const targets: Record<string, string> = tool === autopilotTool ? autopilotStepTargets : computerStepTargets;
  const targetArgument = targets[step];
  if (targetArgument === undefined) return {};
  const titleTool = tool === autopilotTool && !Object.hasOwn(computerStepTargets, step) ? autopilotTool : computerTool;
  return {
    title: t(`mcp.${titleTool}.${step}.done` as CoreKey),
    progress: t(`mcp.${titleTool}.${step}.now` as CoreKey),
    target: readTarget([targetArgument], args),
  };
}

function readTarget(argumentNames: readonly string[], args: ToolArguments): string | undefined {
  for (const key of argumentNames) {
    const value = args?.[key];
    if (typeof value !== "string") continue;
    const firstLine = value.trim().split("\n")[0]!.slice(0, MAX_TARGET_LENGTH);
    if (firstLine) return firstLine;
  }
  return undefined;
}

export function describeMcpTool(
  { server, tool }: McpToolName,
  args: ToolArguments,
): McpToolPresentation {
  if (server === CODEBUN_SERVER && tool === dispatchTool) {
    const innerTool = typeof args?.name === "string" ? args.name.trim() : "";
    const innerArguments = args?.arguments;
    if (innerTool && innerTool !== dispatchTool)
      return describeMcpTool({ server, tool: innerTool }, readToolArguments(innerArguments));
  }
  if (server === CODEBUN_SERVER && (codebunToolNames as readonly string[]).includes(tool))
    return {
      ...(["get_goal", "update_goal", "update_goal_steps"].includes(tool) ? { isGoalControl: true } : {}),
      kind: tool === "spawn_agent" ? "delegate" : "other",
      title: t(`mcp.${tool}.done` as CoreKey),
      progress: t(`mcp.${tool}.now` as CoreKey),
      target: readTarget(targetArguments[tool] ?? [], args),
      ...(tool === computerTool || tool === autopilotTool ? describeComputerStep(tool, args) : {}),
      ...(agentTargetTools.has(tool) ? { targetIsAgent: true } : {}),
      server,
    };
  return { kind: "other", title: `${server} · ${humanizeToolName(tool)}`, server };
}

function readToolArguments(args: unknown): ToolArguments {
  return args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined;
}
