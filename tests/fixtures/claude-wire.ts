#!/usr/bin/env bun
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.1.318 (Claude Code fixture)");
  process.exit(0);
}
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(
    JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      subscriptionType: "max",
    }),
  );
  process.exit(0);
}
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
let pending: string | undefined;
let questionHook: string | undefined;
let hasReadGoal = false;

function bridgeResponse(request: Record<string, unknown>) {
  if (request.subtype === "mcp_status")
    return { mcpServers: [{ name: "codebun", status: "connected" }] };
  if (request.subtype !== "mcp_call") return {};
  if (request.tool !== "mcp__codebun__get_goal" || request.check_permissions !== true ||
      request.result_not_for_model !== true) throw new Error("Unexpected bridge probe");
  const isError = !hasReadGoal;
  hasReadGoal = true;
  return { isError, content: [{ type: "text", text: isError ? "Disconnected" : "null" }] };
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    const subtype = message.request.subtype;
    if (subtype === "initialize")
      questionHook = message.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response:
          subtype === "initialize"
            ? {
                commands: [],
                agents: [],
                capabilities: ["mcp_call_check_permissions_v1", "mcp_call_result_not_for_model_v1"],
                models: [{ value: "fixture", displayName: "Fixture" }],
                account: {},
                output_style: "default",
                available_output_styles: [],
              }
            : bridgeResponse(message.request),
      },
    });
    if (subtype === "interrupt") {
      send({
        type: "result",
        subtype: "error_during_execution",
        errors: ["Interrupted"],
        usage: { input_tokens: 1, output_tokens: 0 },
        total_cost_usd: 0,
        session_id: "wire-session",
      });
    }
  } else if (message.type === "user") {
    send({
      type: "system",
      subtype: "init",
      session_id: "wire-session",
      cwd: process.cwd(),
      tools: ["Read"],
      mcp_servers: [],
      model: "fixture",
      permissionMode: "bypassPermissions",
      apiKeySource: "env",
      uuid: crypto.randomUUID(),
    });
    if (!questionHook) throw new Error("Question hook was not registered");
    pending = "question-1";
    send({
      type: "control_request",
      request_id: pending,
      request: {
        subtype: "hook_callback",
        callback_id: questionHook,
        tool_use_id: "question-tool",
        input: {
          hook_event_name: "PreToolUse",
          session_id: "wire-session",
          cwd: process.cwd(),
          transcript_path: "",
          tool_name: "AskUserQuestion",
          tool_input: { questions: [{ question: "Which file?" }] },
          tool_use_id: "question-tool",
        },
      },
    });
  } else if (
    message.type === "control_response" &&
    message.response.request_id === pending
  ) {
    const answer = message.response.response?.hookSpecificOutput;
    if (
      answer?.permissionDecision !== "allow" ||
      answer.updatedInput?.answers?.["Which file?"] !== "main.txt"
    )
      throw new Error("Question answer was not preserved");
    send({
      type: "stream_event",
      session_id: "wire-session",
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "CLAUDE_WIRE_OK" },
      },
    });
    send({
      type: "result",
      subtype: "success",
      result: "CLAUDE_WIRE_OK",
      usage: { input_tokens: 2, output_tokens: 3 },
      total_cost_usd: 0.00001,
      session_id: "wire-session",
      is_error: false,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      modelUsage: {},
      permission_denials: [],
      stop_reason: "end_turn",
      uuid: crypto.randomUUID(),
    });
    pending = undefined;
  }
}
