#!/usr/bin/env bun
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.1.319 (Claude Code fixture)");
  process.exit(0);
}
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
const session_id = "native-session";
const send = (message: Record<string, unknown>) =>
  process.stdout.write(
    JSON.stringify({ session_id, uuid: crypto.randomUUID(), ...message }) + "\n",
  );
const assistant = (content: unknown[], parent: string | null = null) =>
  send({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { role: "assistant", content },
  });
const result = (tool_use_id: string, content: string) =>
  send({
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id, content }],
    },
  });
const text = (value: string, parent: string | null = null) =>
  send({
    type: "stream_event",
    parent_tool_use_id: parent,
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: value },
    },
  });
let stopHook: string | undefined;
const canAsk = process.argv.some((arg) =>
  arg.startsWith("--permission-prompt-tool"),
);
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    if (message.request.subtype === "initialize")
      stopHook = message.request.hooks?.SubagentStop?.[0]?.hookCallbackIds?.[0];
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response:
          message.request.subtype === "initialize"
            ? {
                commands: [],
                agents: [],
                models: [{ value: "fixture", displayName: "Fixture" }],
                account: {},
                output_style: "default",
                available_output_styles: [],
              }
            : {},
      },
    });
  } else if (message.type === "user") {
    send({
      type: "system",
      subtype: "init",
      cwd: process.cwd(),
      tools: canAsk ? ["Agent", "AskUserQuestion"] : ["Agent"],
      mcp_servers: [],
      model: "fixture",
      permissionMode: "bypassPermissions",
      apiKeySource: "none",
    });
    assistant([
      {
        type: "tool_use",
        id: "agent-fg",
        name: "Agent",
        input: {
          subagent_type: "Explore",
          description: "Map the adapters",
          prompt: "Find every adapter\nand list them",
        },
      },
    ]);
    send({
      type: "system",
      subtype: "task_started",
      task_id: "task-fg",
      tool_use_id: "agent-fg",
      task_type: "local_agent",
      subagent_type: "Explore",
      description: "Map the adapters",
      is_backgrounded: false,
    });
    assistant(
      [
        {
          type: "tool_use",
          id: "read-1",
          name: "Read",
          input: { file_path: "src/adapters/engines/claude.ts" },
        },
      ],
      "agent-fg",
    );
    text("SUBAGENT WORDS", "agent-fg");
    result("agent-fg", "Three adapters.\nDetails follow.");
    assistant([
      {
        type: "tool_use",
        id: "agent-bg",
        name: "Agent",
        input: {
          subagent_type: "general-purpose",
          description: "Run the test suite",
          prompt: "Run everything",
          run_in_background: true,
        },
      },
    ]);
    send({
      type: "system",
      subtype: "task_started",
      task_id: "task-bg",
      tool_use_id: "agent-bg",
      task_type: "local_agent",
      subagent_type: "general-purpose",
      description: "Run the test suite",
      is_backgrounded: true,
    });
    send({
      type: "system",
      subtype: "task_started",
      task_id: "task-sh",
      task_type: "local_bash",
      description: "bun test --watch",
      is_backgrounded: true,
    });
    result("agent-bg", "Async agent launched successfully.");
    send({
      type: "system",
      subtype: "task_progress",
      task_id: "task-bg",
      tool_use_id: "agent-bg",
      description: "Run the test suite",
      usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 },
      last_tool_name: "Bash",
    });
    if (!canAsk) throw new Error("AskUserQuestion is not offered");
    send({
      type: "control_request",
      request_id: "bash-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "bash-tool",
        input: { command: "python3 - <<'EOF'\nprint(1)\nEOF" },
      },
    });
  } else if (
    message.type === "control_response" &&
    message.response.request_id === "bash-1"
  ) {
    if (message.response.response?.behavior !== "allow")
      throw new Error("Bash was not approved without a person");
    send({
      type: "control_request",
      request_id: "ask-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        tool_use_id: "question-tool",
        input: {
          questions: [
            {
              question: "Which runner?",
              header: "Runner",
              options: [
                { label: "bun", description: "bun test", preview: "bun test" },
                { label: "vitest", description: "vitest run" },
              ],
            },
          ],
        },
      },
    });
  } else if (
    message.type === "control_response" &&
    message.response.request_id === "ask-1"
  ) {
    const answer = message.response.response;
    if (
      answer?.behavior !== "allow" ||
      answer.updatedInput?.answers?.["Which runner?"] !== "bun" ||
      answer.updatedInput.questions?.[0]?.header !== "Runner" ||
      answer.updatedInput.annotations?.["Which runner?"]?.notes !== "Run in watch mode"
    )
      throw new Error("Question answer was not preserved");
    if (!stopHook) throw new Error("Missing subagent message hook");
    send({
      type: "control_request",
      request_id: "subagent-stop",
      request: {
        subtype: "hook_callback",
        callback_id: stopHook,
        input: {
          hook_event_name: "SubagentStop",
          agent_id: "task-bg",
          agent_type: "general-purpose",
          agent_transcript_path: "",
          session_id,
          cwd: process.cwd(),
          transcript_path: "",
          stop_hook_active: false,
        },
      },
    });
  } else if (message.type === "control_response" && message.response.request_id === "subagent-stop") {
    const context = message.response.response?.hookSpecificOutput;
    if (context?.hookEventName !== "SubagentStop" || !context.additionalContext.includes("Check the API"))
      throw new Error("Missing addressed message");
    assistant([{ type: "text", text: "Checking the API." }], "agent-bg");
    text("NATIVE_OK");
    send({
      type: "result",
      subtype: "success",
      result: "NATIVE_OK",
      usage: { input_tokens: 2, output_tokens: 3 },
      total_cost_usd: 0,
      is_error: false,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      modelUsage: {},
      permission_denials: [],
      stop_reason: "end_turn",
    });
    send({
      type: "system",
      subtype: "task_notification",
      task_id: "task-bg",
      tool_use_id: "agent-bg",
      status: "completed",
      output_file: "",
      summary: "42 pass, 0 fail",
    });
  }
}
