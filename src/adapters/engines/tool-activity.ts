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

export function describeClaudeTool(name: string, input: any): ToolActivity {
  const mcpTool = parseMcpToolName(name, curatedMcpNames);
  if (mcpTool) return describeMcpTool(mcpTool, input);
  if (questionToolName.test(name)) return questionActivity(input);
  const path = input?.file_path || input?.notebook_path || input?.path;
  switch (name) {
    case "Read":
      return {
        kind: "read",
        title: name,
        target: path,
        ...fileLocation(path, input?.offset),
      };
    case "Write":
      return {
        kind: "write",
        title: name,
        target: path,
        ...fileLocation(path),
      };
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return { kind: "edit", title: name, target: path, ...fileLocation(path) };
    case "Bash":
      return { kind: "run", title: name, target: shellCommand(input?.command) };
    case "Grep":
      return {
        kind: "search",
        title: name,
        target: `"${input?.pattern ?? ""}"${input?.path ? ` ${t("tool.in", { path: input.path })}` : ""}`,
      };
    case "Glob":
      return { kind: "list", title: name, target: input?.pattern };
    case "WebFetch":
      return { kind: "web", title: name, target: input?.url };
    case "WebSearch":
      return { kind: "web", title: name, target: input?.query };
    case "Task":
    case "Agent":
      return delegateActivity(input?.description || input?.prompt);
    case "TodoWrite":
      return { kind: "other", title: t("tool.planUpdated") };
    default:
      return { kind: "other", title: name };
  }
}

export function describeCodexItem(item: any): ToolActivity | undefined {
  switch (item?.type) {
    case "commandExecution": {
      const action = item.commandActions?.[0];
      if (action?.type === "read")
        return {
          kind: "read",
          title: t("tool.read"),
          target: action.path || action.name,
          ...fileLocation(action.path),
        };
      if (action?.type === "search")
        return {
          kind: "search",
          title: t("tool.search"),
          target: `"${action.query ?? ""}"${action.path ? ` ${t("tool.in", { path: action.path })}` : ""}`,
        };
      if (action?.type === "listFiles")
        return {
          kind: "list",
          title: t("tool.files"),
          target: action.path || ".",
        };
      return {
        kind: "run",
        title: t("tool.command"),
        target: shellCommand(item.command),
      };
    }
    case "fileChange":
      return {
        kind: "edit",
        title: t("tool.files"),
        target: (item.changes || [])
          .map((change: any) => change.path)
          .filter(Boolean)
          .join(", "),
        ...fileLocation(
          item.changes?.[0]?.path,
          firstHunkLine(item.changes?.[0]?.diff),
        ),
      };
    case "mcpToolCall":
      return describeMcpTool(
        { server: String(item.server), tool: String(item.tool) },
        item.arguments,
      );
    case "webSearch":
      return { kind: "web", title: t("tool.webSearch"), target: item.query };
    case "imageView":
      return { kind: "read", title: t("tool.image"), target: item.path };
    case "collabAgentToolCall":
      return delegateActivity(item.prompt);
    case "dynamicToolCall":
      return questionToolName.test(String(item.tool))
        ? questionActivity(item.arguments)
        : { kind: "other", title: item.tool || t("tool.generic") };
    case "contextCompaction":
      return { kind: "other", title: t("tool.compacted") };
    default:
      return undefined;
  }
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

export function describeAcpTool(
  update: any,
  sessionMcpNames: readonly string[] = [],
): ToolActivity {
  const mcpTool = parseMcpToolName(String(update?.title ?? ""), [
    ...curatedMcpNames,
    ...sessionMcpNames,
  ]);
  const kind = acpKinds[update?.kind] ?? "other";
  const title = update?.title || update?.toolCallId || t("tool.generic");
  const location = update?.locations?.[0];
  const path = location?.path;
  if (mcpTool) {
    const presentation = describeMcpTool(mcpTool, update?.rawInput);
    const nativeLocation = fileLocation(path, location?.line);
    return {
      ...presentation,
      kind: update?.kind == null ? presentation.kind : kind,
      ...nativeLocation,
      ...(nativeLocation.path ? { target: nativeLocation.path, targetIsAgent: undefined } : {}),
    };
  }
  if (questionToolName.test(String(update?.title ?? ""))) return questionActivity(update?.rawInput);
  if (kind === "run" && update?.rawInput?.command)
    return { kind, title: t("tool.command"), target: shellCommand(update.rawInput.command) };
  if (kind !== "other" && path)
    return {
      kind,
      title,
      target: path,
      ...(kind === "read" || kind === "edit"
        ? fileLocation(path, location.line)
        : {}),
    };
  if (kind === "run" || kind === "search" || kind === "web")
    return { kind, title, target: title };
  return { kind: "other", title };
}
