import { t } from "../../i18n/core";
import type { ToolKind } from "../../domain/types";
import { describeMcpTool, parseMcpToolName } from "../../domain/mcp-tool-presentation";
import { CURATED_MCPS } from "../mcp/curated-mcps";

export interface ToolActivity {
  kind: ToolKind;
  title: string;
  target?: string;
  targetIsAgent?: boolean;
  path?: string;
  line?: number;
  progress?: string;
  server?: string;
}

const questionToolName = /^(askuserquestion|ask_?question|request_?user_?input|question)$/i;

const questionActivity = (input: any): ToolActivity => ({
  kind: "other",
  title: t("tool.question"),
  target: firstLine(input?.questions?.[0]?.question ?? input?.question) || undefined,
});

const curatedMcpNames = CURATED_MCPS.map((server) => server.name);

const firstLine = (value: unknown) =>
  typeof value === "string" ? value.trim().split("\n")[0]!.slice(0, 160) : "";

export function shellCommand(command: unknown) {
  const text = Array.isArray(command)
    ? command.join(" ")
    : String(command ?? "");
  const wrapped = /^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(
    text.trim(),
  );
  const full = (wrapped ? wrapped[2]! : text).trim();
  const line = firstLine(full);
  return line.length < full.length ? `${line} …` : line;
}

export function fileLocation(
  path: unknown,
  line?: unknown,
): { path?: string; line?: number } {
  if (typeof path !== "string" || !path) return {};
  return Number.isInteger(line) && (line as number) > 0
    ? { path, line: line as number }
    : { path };
}

const firstHunkLine = (diff: unknown) => {
  const found =
    typeof diff === "string" ? /^@@ -\S+ \+(\d+)/m.exec(diff) : null;
  return found ? Number(found[1]) : undefined;
};

const delegateActivity = (prompt: unknown): ToolActivity => ({
  kind: "delegate",
  title: t("tool.subagent"),
  target: firstLine(prompt) || undefined,
});

type ClaudeToolDescriber = (input: any, name: string) => ToolActivity;

const claudeToolPath = (input: any) =>
  input?.file_path || input?.notebook_path || input?.path;

const describeClaudeFileTool =
  (kind: ToolKind): ClaudeToolDescriber =>
  (input, name) => {
    const path = claudeToolPath(input);
    const line = kind === "read" ? input?.offset : undefined;
    return { kind, title: name, target: path, ...fileLocation(path, line) };
  };

const describeClaudeTargetTool =
  (kind: ToolKind, target: (input: any) => string): ClaudeToolDescriber =>
  (input, name) => ({ kind, title: name, target: target(input) });

const describeClaudeDelegation: ClaudeToolDescriber = (input) =>
  delegateActivity(input?.description || input?.prompt);

const searchTarget = (query: unknown, path: unknown) =>
  `"${query ?? ""}"${path ? ` ${t("tool.in", { path: path as string })}` : ""}`;

const claudeToolDescribers = new Map<string, ClaudeToolDescriber>([
  ["Read", describeClaudeFileTool("read")],
  ["Write", describeClaudeFileTool("write")],
  ["Edit", describeClaudeFileTool("edit")],
  ["MultiEdit", describeClaudeFileTool("edit")],
  ["NotebookEdit", describeClaudeFileTool("edit")],
  ["Bash", describeClaudeTargetTool("run", (input) => shellCommand(input?.command))],
  [
    "Grep",
    describeClaudeTargetTool("search", (input) =>
      searchTarget(input?.pattern, input?.path),
    ),
  ],
  ["Glob", describeClaudeTargetTool("list", (input) => input?.pattern)],
  ["WebFetch", describeClaudeTargetTool("web", (input) => input?.url)],
  ["WebSearch", describeClaudeTargetTool("web", (input) => input?.query)],
  ["Task", describeClaudeDelegation],
  ["Agent", describeClaudeDelegation],
  ["TodoWrite", () => ({ kind: "other", title: t("tool.planUpdated") })],
]);

export function describeClaudeTool(name: string, input: any): ToolActivity {
  const mcpTool = parseMcpToolName(name, curatedMcpNames);
  if (mcpTool) return describeMcpTool(mcpTool, input);
  if (questionToolName.test(name)) return questionActivity(input);
  const describe = claudeToolDescribers.get(name);
  return describe ? describe(input, name) : { kind: "other", title: name };
}

const codexCommandActions = new Map<string, (action: any) => ToolActivity>([
  [
    "read",
    (action) => ({
      kind: "read",
      title: t("tool.read"),
      target: action.path || action.name,
      ...fileLocation(action.path),
    }),
  ],
  [
    "search",
    (action) => ({
      kind: "search",
      title: t("tool.search"),
      target: searchTarget(action.query, action.path),
    }),
  ],
  [
    "listFiles",
    (action) => ({
      kind: "list",
      title: t("tool.files"),
      target: action.path || ".",
    }),
  ],
]);

function describeCodexCommand(item: any): ToolActivity {
  const action = item.commandActions?.[0];
  const describe = codexCommandActions.get(action?.type);
  if (describe) return describe(action);
  return {
    kind: "run",
    title: t("tool.command"),
    target: shellCommand(item.command),
  };
}

function describeCodexFileChange(item: any): ToolActivity {
  const firstChange = item.changes?.[0];
  return {
    kind: "edit",
    title: t("tool.files"),
    target: (item.changes || [])
      .map((change: any) => change.path)
      .filter(Boolean)
      .join(", "),
    ...fileLocation(firstChange?.path, firstHunkLine(firstChange?.diff)),
  };
}

const describeCodexDynamicTool = (item: any): ToolActivity =>
  questionToolName.test(String(item.tool))
    ? questionActivity(item.arguments)
    : { kind: "other", title: item.tool || t("tool.generic") };

const codexItemDescribers = new Map<string, (item: any) => ToolActivity>([
  ["commandExecution", describeCodexCommand],
  ["fileChange", describeCodexFileChange],
  [
    "mcpToolCall",
    (item) =>
      describeMcpTool(
        { server: String(item.server), tool: String(item.tool) },
        item.arguments,
      ),
  ],
  [
    "webSearch",
    (item) => ({ kind: "web", title: t("tool.webSearch"), target: item.query }),
  ],
  [
    "imageView",
    (item) => ({ kind: "read", title: t("tool.image"), target: item.path }),
  ],
  ["collabAgentToolCall", (item) => delegateActivity(item.prompt)],
  ["dynamicToolCall", describeCodexDynamicTool],
  ["contextCompaction", () => ({ kind: "other", title: t("tool.compacted") })],
]);

export function describeCodexItem(item: any): ToolActivity | undefined {
  return codexItemDescribers.get(item?.type)?.(item);
}

const acpKinds: Record<string, ToolKind> = {
  read: "read",
  edit: "edit",
  delete: "edit",
  move: "edit",
  search: "search",
  execute: "run",
  fetch: "web",
};

function describeAcpMcpTool(
  mcpTool: NonNullable<ReturnType<typeof parseMcpToolName>>,
  update: any,
): ToolActivity {
  const presentation = describeMcpTool(mcpTool, update?.rawInput);
  const location = update?.locations?.[0];
  const nativeLocation = fileLocation(location?.path, location?.line);
  return {
    ...presentation,
    kind:
      update?.kind == null
        ? presentation.kind
        : (acpKinds[update.kind] ?? "other"),
    ...nativeLocation,
    ...(nativeLocation.path
      ? { target: nativeLocation.path, targetIsAgent: undefined }
      : {}),
  };
}

function describeAcpNativeTool(update: any): ToolActivity {
  const kind = acpKinds[update?.kind] ?? "other";
  const title = update?.title || update?.toolCallId || t("tool.generic");
  const location = update?.locations?.[0];
  const path = location?.path;
  if (kind === "run" && update?.rawInput?.command)
    return {
      kind,
      title: t("tool.command"),
      target: shellCommand(update.rawInput.command),
    };
  if (kind !== "other" && path) {
    const hasLine = kind === "read" || kind === "edit";
    return {
      kind,
      title,
      target: path,
      ...(hasLine ? fileLocation(path, location.line) : {}),
    };
  }
  if (kind === "run" || kind === "search" || kind === "web")
    return { kind, title, target: title };
  return { kind: "other", title };
}

export function describeAcpTool(
  update: any,
  sessionMcpNames: readonly string[] = [],
): ToolActivity {
  const title = String(update?.title ?? "");
  const mcpTool = parseMcpToolName(title, [
    ...curatedMcpNames,
    ...sessionMcpNames,
  ]);
  if (mcpTool) return describeAcpMcpTool(mcpTool, update);
  if (questionToolName.test(title)) return questionActivity(update?.rawInput);
  return describeAcpNativeTool(update);
}
