import { t } from "../../i18n/core";
import type {
  CanUseTool,
  EffortLevel,
  HookCallback,
  Options,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeHook } from "../rtk";
import type { EventSink, SessionOptions } from "../../domain/types";
import type { resolveSettings } from "./model-settings";
import { scopedClaudeSpawn } from "./claude-process";
import { btwTools } from "../../application/btw";
import { CODEBUN_SERVER } from "../../domain/mcp-tool-presentation";

function markdownPreview(preview: unknown) {
  if (typeof preview !== "string" || !preview.trim()) return undefined;
  const content = preview.includes("```") ? preview : `\`\`\`\n${preview}\n\`\`\``;
  return { kind: "markdown" as const, content };
}

function noteAnnotations(input: Record<string, any>, notes: Record<string, string> | undefined) {
  if (!notes) return {};
  const annotated = Object.entries(notes).map(([question, text]) => [
    question,
    { ...input.annotations?.[question], notes: text },
  ]);
  return { annotations: { ...input.annotations, ...Object.fromEntries(annotated) } };
}

function claudeQuestionAsker(sink: EventSink) {
  return async (input: Record<string, any>, toolUseID?: string) => {
    const questions = (input.questions || []).map((asked: any) => ({
      question: asked.question,
      header: asked.header,
      options: asked.options?.map((option: any) => option.label),
      descriptions: asked.options?.some((option: any) => option.description)
        ? asked.options.map((option: any) => option.description)
        : undefined,
      previews: asked.options?.some((option: any) => option.preview)
        ? asked.options.map((option: any) => markdownPreview(option.preview))
        : undefined,
      multiple: asked.multiSelect === true || undefined,
      allowsOtherAnswer: true,
    }));
    const answer = await sink.ask({
      id: `claude:${toolUseID}`,
      title: t("adapter.question", { name: "Claude" }),
      detail: "",
      questions,
    });
    return answer.allow
      ? {
          ...input,
          ...noteAnnotations(input, answer.notes),
          answers:
            answer.answers ||
            Object.fromEntries(
              questions.map((asked: any) => [
                asked.question,
                answer.text || "",
              ]),
            ),
        }
      : undefined;
  };
}

type AskClaudeQuestion = ReturnType<typeof claudeQuestionAsker>;

const WORKSPACE_READING_TOOLS = ["Read", "Glob", "Grep"];

function workspaceReadingTools(options: SessionOptions) {
  return options.canReadWorkspace ? WORKSPACE_READING_TOOLS : [];
}

function isAllowedInReadOnlySession(options: SessionOptions, name: string) {
  if (workspaceReadingTools(options).includes(name)) return true;
  return !!options.bridge && btwTools.some((tool) => name === `mcp__${CODEBUN_SERVER}__${tool}`);
}

function toolPermission(
  options: SessionOptions,
  askQuestion: AskClaudeQuestion,
): CanUseTool {
  return async (name, input, { toolUseID }) => {
    if (options.readOnly)
      return isAllowedInReadOnlySession(options, name)
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Read-only session" };
    if (name !== "AskUserQuestion")
      return { behavior: "allow", updatedInput: input };
    const updatedInput = await askQuestion(input, toolUseID);
    return updatedInput
      ? { behavior: "allow", updatedInput }
      : { behavior: "deny", message: t("claude.questionCancelled") };
  };
}

function answerQuestionHook(askQuestion: AskClaudeQuestion): HookCallback {
  return async (event, toolUseID) => {
    if (
      event.hook_event_name !== "PreToolUse" ||
      event.tool_name !== "AskUserQuestion"
    )
      return {};
    const updatedInput = await askQuestion(
      event.tool_input as Record<string, any>,
      toolUseID,
    );
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        ...(updatedInput
          ? { permissionDecision: "allow" as const, updatedInput }
          : {
              permissionDecision: "deny" as const,
              permissionDecisionReason: t("claude.questionCancelled"),
            }),
      },
    };
  };
}

function mcpServerConfigs(
  options: SessionOptions,
): NonNullable<Options["mcpServers"]> {
  const servers = Object.fromEntries(
    Object.entries(options.mcp || {}).map(([name, server]) => [
      name,
      server.type === "stdio"
        ? { type: "stdio" as const, command: server.command!, args: server.args, env: server.env }
        : { type: "http" as const, url: server.url!, headers: server.headers },
    ]),
  );
  if (!options.bridge) return servers;
  delete servers[CODEBUN_SERVER];
  return { [CODEBUN_SERVER]: { type: "stdio", ...options.bridge }, ...servers };
}

export function claudeQueryOptions(
  executable: string,
  options: SessionOptions,
  settings: ReturnType<typeof resolveSettings> | undefined,
  sink: EventSink,
): Options {
  const askQuestion = claudeQuestionAsker(sink);
  return {
    cwd: options.cwd,
    projectConfigRoot: options.originCwd,
    pathToClaudeCodeExecutable: executable,
    ...scopedClaudeSpawn(),
    model: options.model,
    ...(settings?.effort ? { effort: settings.effort as EffortLevel } : {}),
    ...(settings?.thinking
      ? {
          thinking: {
            type: "adaptive" as const,
            display: "summarized" as const,
          },
        }
      : {}),
    resume: options.resume,
    settingSources: ["user", "project", "local"],
    additionalDirectories: options.roots,
    includePartialMessages: true,
    forwardSubagentText: true,
    ...(options.readOnly
      ? {
          tools: workspaceReadingTools(options),
          permissionMode: "plan" as const,
        }
      : {
          permissionMode: "bypassPermissions" as const,
          allowDangerouslySkipPermissions: true,
        }),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: options.instructions,
    },
    mcpServers: mcpServerConfigs(options),
    canUseTool: toolPermission(options, askQuestion),
    hooks: {
      PreToolUse: [
        {
          matcher: "AskUserQuestion",
          timeout: 3600,
          hooks: [answerQuestionHook(askQuestion)],
        },
        ...(options.rtk
          ? [
              {
                matcher: "Bash",
                timeout: 10,
                hooks: [claudeHook(options.rtk)],
              },
            ]
          : []),
      ],
    },
  };
}
