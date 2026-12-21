#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [engine, log, scenario = "normal"] = process.argv.slice(2, 5);
const args = process.argv.slice(5);
const record = (data: unknown) =>
  appendFile(log!, JSON.stringify({ engine, ...(data as object) }) + "\n");
await record({ args, ...(scenario === "rtk-path" ? { rtk: Bun.which("rtk") } : {}) });
const argument = (name: string) =>
  args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1) ||
  (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
if (args.includes("--version")) {
  console.log("1.5.0 (settings fixture)");
  process.exit(0);
}
if (engine === "claude" && args[0] === "auth") {
  console.log(
    JSON.stringify({
      loggedIn: scenario !== "auth",
      authMethod: "claude.ai",
      subscriptionType: "max",
    }),
  );
  process.exit(scenario === "auth" ? 1 : 0);
}
if (engine === "antigravity" && args.includes("-p")) {
  if (scenario === "auth") {
    console.log(JSON.stringify({ status: "ERROR", error: "Not logged in" }));
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          token: "private-token",
          groups: [
            {
              name: "Gemini",
              buckets: [
                {
                  name: "Weekly",
                  remaining_fraction: 0.65,
                  reset_time: "2026-11-13T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    }),
  );
  process.exit(0);
}
const send = (value: unknown) =>
  process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id: unknown, result: unknown) =>
  send({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string) =>
  send({
    jsonrpc: "2.0",
    id,
    error: { code, message, data: { token: "private-token" } },
  });
let acpModel = "gemini-first",
  thought = "low";
let pendingPrompt: unknown;
const levels = () =>
  acpModel === "gemini-second" ? ["medium", "high", "max"] : ["low", "high"];
const config = () => [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: acpModel,
    options: ["gemini-first", "gemini-second", "basic"].map((value) => ({
      value,
      name: value,
    })),
  },
  ...(acpModel === "basic"
    ? []
    : [
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: thought,
          options: levels().map((value) => ({ value, name: value })),
        },
      ]),
];
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  await record({ message });
  if (engine === "claude") {
    if (message.type === "control_request") {
      const subtype = message.request.subtype;
      if (subtype === "get_usage" && scenario === "unsupported") {
        send({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: message.request_id,
            error: "Unknown control request: get_usage",
          },
        });
        continue;
      }
      const selected = argument("--model") || "claude-second";
      const model = selected === "first" ? "claude-first" : selected;
      const response =
        subtype === "initialize"
          ? {
              commands: [],
              agents: [],
              account: {},
              output_style: "default",
              available_output_styles: [],
              models: [
                {
                  value: "default",
                  resolvedModel: "claude-first",
                  displayName: "Default",
                  description: "Native default",
                  supportedEffortLevels: ["low", "high", "max"],
                  supportsAdaptiveThinking: true,
                },
                {
                  value: "first",
                  resolvedModel: "claude-first",
                  displayName: "First",
                  description: "First model",
                  supportedEffortLevels: ["low", "high", "max"],
                  supportsAdaptiveThinking: true,
                },
                {
                  value: "second",
                  resolvedModel: "claude-second",
                  displayName: "Second",
                  description: "Second model",
                  supportedEffortLevels: ["medium", "high"],
                  supportsAdaptiveThinking: true,
                },
                {
                  value: "basic",
                  resolvedModel: "basic",
                  displayName: "Basic",
                  description: "No effort",
                },
              ],
            }
          : subtype === "get_settings"
            ? {
                applied: {
                  model: model === "second" ? "claude-second" : model,
                  effort: argument("--effort") || "medium",
                },
                effective: { token: "private-token" },
              }
            : subtype === "get_usage"
              ? {
                  session: {
                    total_cost_usd: 1.25,
                    model_usage: {
                      fixture: { inputTokens: 20, outputTokens: 10 },
                    },
                  },
                  subscription_type: "max",
                  rate_limits_available: true,
                  rate_limits: {
                    seven_day: {
                      utilization: 40,
                      resets_at: "2026-11-13T00:00:00Z",
                    },
                  },
                  token: "private-token",
                }
              : {};
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response,
        },
      });
    } else if (message.type === "user") {
      send({
        type: "system",
        subtype: "init",
        session_id: "fixture-claude",
        model: argument("--model") || "claude-second",
        tools: [],
        mcp_servers: [],
        permissionMode: "default",
        uuid: crypto.randomUUID(),
      });
      if (scenario === "tools") {
        send({
          type: "assistant",
          session_id: "fixture-claude",
          parent_tool_use_id: null,
          uuid: crypto.randomUUID(),
          message: {
            id: "msg-tools",
            type: "message",
            role: "assistant",
            model: "claude-second",
            content: [
              {
                type: "tool_use",
                id: "tool-read",
                name: "Read",
                input: { file_path: "src/login.ts" },
              },
              {
                type: "tool_use",
                id: "tool-test",
                name: "Bash",
                input: { command: "bun test" },
              },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
        send({
          type: "user",
          session_id: "fixture-claude",
          parent_tool_use_id: null,
          uuid: crypto.randomUUID(),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-read",
                content: "export {}",
              },
              {
                type: "tool_result",
                tool_use_id: "tool-test",
                is_error: true,
                content: "1 fail",
              },
            ],
          },
        });
      }
      if (scenario === "notices") {
        send({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 1,
          error_status: 529,
          error: "overloaded",
          session_id: "fixture-claude",
          uuid: crypto.randomUUID(),
        });
        send({
          type: "assistant",
          session_id: "fixture-claude",
          parent_tool_use_id: null,
          uuid: crypto.randomUUID(),
          message: {
            id: "msg-plan",
            type: "message",
            role: "assistant",
            model: "claude-second",
            content: [
              {
                type: "tool_use",
                id: "tool-todo",
                name: "TodoWrite",
                input: { todos: [{ content: "Ler o código", status: "in_progress", activeForm: "Lendo" }, { content: "Testar", status: "pending", activeForm: "Testando" }] },
              },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
      }
      if (scenario === "context") {
        const assistant = (parent: string | null, input: number) =>
          send({
            type: "assistant",
            session_id: "fixture-claude",
            parent_tool_use_id: parent,
            uuid: crypto.randomUUID(),
            message: {
              id: "msg-context",
              type: "message",
              role: "assistant",
              model: "claude-second",
              content: [],
              usage: {
                input_tokens: input,
                cache_read_input_tokens: 300,
                cache_creation_input_tokens: 20,
                output_tokens: 9,
              },
            },
          });
        assistant(null, 1);
        assistant(null, 1);
        assistant("tool-task", 5000);
      }
      if (scenario === "reasoning")
        send({
          type: "stream_event",
          session_id: "fixture-claude",
          parent_tool_use_id: null,
          uuid: crypto.randomUUID(),
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Lendo o código" },
          },
        });
      send({
        type: "result",
        subtype: "success",
        result: "SETTINGS_OK",
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: scenario === "metrics" ? 1 : 0,
        session_id: "fixture-claude",
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        modelUsage: scenario === "metrics" ? {
          sonnet: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 80, cacheCreationInputTokens: 10, costUSD: .9 },
          haiku: { inputTokens: 5, outputTokens: 10, cacheReadInputTokens: 5, cacheCreationInputTokens: 0, costUSD: .1 },
        } : scenario === "context" ? {
          "claude-haiku": { inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow: 100 },
          "claude-second[1m]": { inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow: 1000000 },
        } : {},
        permission_denials: [],
        stop_reason: "end_turn",
        uuid: crypto.randomUUID(),
      });
    }
    continue;
  }
  if (engine === "codex" && message.id === "native-elicit" && !message.method) {
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id: "fixture-turn", status: "completed" } },
    });
    continue;
  }
  if (message.id === "native-question" && !message.method) {
    reply(pendingPrompt, { stopReason: message.result?.action === "accept" ? "end_turn" : "cancelled" });
    continue;
  }
  if (message.id === "native-permission" && !message.method) {
    if (engine === "codex")
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: "fixture-turn", status: "completed" } },
      });
    else reply(pendingPrompt, { stopReason: "end_turn" });
    continue;
  }
  const { id, method, params = {} } = message;
  if (id === undefined) continue;
  if (engine === "codex") {
    if (method === "initialize") reply(id, {});
    else if (method === "account/read")
      reply(id, {
        requiresOpenaiAuth: true,
        account: scenario === "auth" ? null : { type: "chatgpt" },
      });
    else if (method === "model/list")
      reply(
        id,
        params.cursor
          ? {
              data: [
                {
                  id: "codex-second",
                  model: "codex-second",
                  displayName: "Second",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "low" },
                    { reasoningEffort: "xhigh" },
                    { reasoningEffort: "ultra" },
                  ],
                  defaultReasoningEffort: "low",
                },
                {
                  id: "basic",
                  model: "basic",
                  displayName: "Basic",
                  supportedReasoningEfforts: [],
                },
              ],
              nextCursor: null,
            }
          : {
              data: [
                {
                  id: "codex-first",
                  model: "codex-first",
                  displayName: "First",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "low" },
                    { reasoningEffort: "high" },
                  ],
                  defaultReasoningEffort: "low",
                  isDefault: true,
                },
              ],
              nextCursor: "page-two",
            },
      );
    else if (method === "thread/start" || method === "thread/resume")
      reply(id, {
        thread: { id: "fixture-codex" },
        model: params.model || "codex-first",
        reasoningEffort: "low",
      });
    else if (method === "turn/start") {
      reply(id, { turn: { id: "fixture-turn" } });
      if (scenario.startsWith("permission")) {
        const additional = scenario === "permissions-extra";
        send({
          jsonrpc: "2.0",
          id: "native-permission",
          method: additional
            ? "item/permissions/requestApproval"
            : "item/commandExecution/requestApproval",
          params: additional
            ? {
                itemId: "fixture-tool",
                permissions: { network: { enabled: true } },
              }
            : { itemId: "fixture-tool", command: "fixture-command" },
        });
      } else if (scenario.startsWith("elicitation")) {
        send({
          jsonrpc: "2.0",
          id: "native-elicit",
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "fixture-codex",
            turnId: "fixture-turn",
            serverName: "codebun",
            mode: "form",
            message: 'Allow the codebun MCP server to run tool "get_goal"?',
            requestedSchema:
              scenario === "elicitation-empty"
                ? { type: "object", properties: {} }
                : {
                    type: "object",
                    properties: {
                      approved: { type: "boolean" },
                      retries: { type: "integer", minimum: 0, maximum: 3 },
                      scope: { type: "string", enum: ["turn", "session"] },
                    },
                    required: ["approved", "retries", "scope"],
                  },
          },
        });
      } else {
        if (scenario === "tools") {
          const notify = (method: string, params: object) =>
            send({ jsonrpc: "2.0", method, params });
          const read = {
            type: "commandExecution",
            id: "read-1",
            command: "bash -lc 'cat src/login.ts'",
            commandActions: [{ type: "read", path: "src/login.ts" }],
            status: "inProgress",
          };
          notify("item/started", { item: read });
          notify("item/completed", {
            item: { ...read, status: "completed", exitCode: 0 },
          });
          const test = {
            type: "commandExecution",
            id: "test-1",
            command: "bash -lc 'bun test'",
            commandActions: [{ type: "unknown", command: "bun test" }],
            status: "inProgress",
          };
          notify("item/started", { item: test });
          notify("item/completed", {
            item: {
              ...test,
              status: "completed",
              exitCode: 1,
              aggregatedOutput: "1 fail",
            },
          });
        }
        if (scenario === "context") {
          const breakdown = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, cachedInputTokens: 0 });
          send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "fixture-codex", tokenUsage: { total: breakdown(900, 90), last: breakdown(300, 21), modelContextWindow: 272000 } } });
        }
        if (scenario === "notices") {
          const notify = (method: string, params: object) =>
            send({ jsonrpc: "2.0", method, params });
          notify("error", { error: { message: "stream disconnected" }, willRetry: true, threadId: "fixture-codex", turnId: "fixture-turn" });
          notify("warning", { message: "low disk" });
          notify("model/rerouted", { fromModel: "codex-first", toModel: "codex-second", threadId: "fixture-codex", turnId: "fixture-turn" });
          notify("turn/plan/updated", { plan: [{ step: "Ler o código", status: "inProgress" }, { step: "Testar", status: "pending" }] });
        }
        if (scenario === "reasoning") {
          const item = { type: "reasoning", id: "fixture-reasoning" };
          const notify = (method: string, params: object) =>
            send({ jsonrpc: "2.0", method, params });
          notify("item/started", { item });
          notify("item/reasoning/summaryTextDelta", { delta: "Lendo o " });
          notify("item/reasoning/summaryTextDelta", { delta: "código" });
          notify("item/reasoning/summaryPartAdded", {});
          notify("item/reasoning/summaryTextDelta", { delta: "Plano pronto" });
          notify("item/completed", { item });
          notify("item/agentMessage/delta", { delta: "Feito" });
        }
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { turn: { id: "fixture-turn", status: "completed" } },
        });
      }
    } else if (method === "account/rateLimits/read") {
      if (scenario === "unsupported") rpcError(id, -32601, "Method not found");
      else
        reply(id, {
          rateLimits: {
            primary: {
              usedPercent: 25,
              windowDurationMins: 300,
              resetsAt: 1794528000,
            },
          },
          accountId: "private-account",
          token: "private-token",
        });
    } else reply(id, {});
  } else {
    if (method === "initialize")
      reply(id, { agentCapabilities: { loadSession: true } });
    else if (method === "session/new" || method === "session/load")
      reply(id, {
        sessionId: "fixture-acp",
        models: {
          currentModelId: "gemini-first-low",
          availableModels: [
            "gemini-first-low",
            "gemini-first-high",
            "gemini-second-medium",
            "gemini-second-high",
            "gemini-second-max",
            "basic",
          ].map((modelId) => ({ modelId, name: modelId })),
        },
        modes: { availableModes: [{ id: "default" }, { id: "plan" }] },
        configOptions: config(),
      });
    else if (method === "session/set_config_option") {
      if (params.configId === "model") {
        acpModel = params.value;
        thought = levels()[0]!;
      } else thought = params.value;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "fixture-acp",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: config(),
          },
        },
      });
      reply(id, { configOptions: config() });
    } else if (method === "session/prompt") {
      if (scenario === "questions") {
        if (pendingPrompt !== undefined) {
          reply(id, { stopReason: "cancelled" });
          continue;
        }
        pendingPrompt = id;
        send({
          jsonrpc: "2.0",
          id: "native-question",
          method: "elicitation/create",
          params: {
            sessionId: "fixture-acp",
            mode: "form",
            message: "Preferences",
            requestedSchema: {
              type: "object",
              properties: {
                q1: { type: "string", title: "Color?", oneOf: [{ const: "1", title: "Blue" }, { const: "2", title: "Green" }] },
                q1_other: { type: "string", title: "Other color" },
                q2: { type: "array", title: "Places?", items: { anyOf: [{ const: "1", title: "Paris, France" }, { const: "2", title: "Rome" }] } },
                q2_other: { type: "string", title: "Other places" },
                q3: { type: "string", title: "Time?", oneOf: [{ const: "1", title: "Morning" }] },
                q3_other: { type: "string", title: "Other time" },
              },
            },
          },
        });
      } else if (scenario === "permission") {
        pendingPrompt = id;
        send({
          jsonrpc: "2.0",
          id: "native-permission",
          method: "session/request_permission",
          params: {
            toolCall: { toolCallId: "fixture-tool" },
            options: [
              { kind: "reject_once", optionId: "reject" },
              { kind: "allow_once", optionId: "once" },
              { kind: "allow_always", optionId: "always" },
            ],
          },
        });
      } else {
        if (scenario === "tools") {
          const update = (body: object) =>
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: "fixture-acp", update: body },
            });
          update({
            sessionUpdate: "tool_call",
            toolCallId: "acp-read",
            title: "Read login",
            kind: "read",
            status: "in_progress",
            locations: [{ path: "src/login.ts" }],
          });
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "acp-read",
            status: "completed",
          });
          update({
            sessionUpdate: "tool_call",
            toolCallId: "acp-test",
            title: "bun test",
            kind: "execute",
            status: "in_progress",
          });
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "acp-test",
            status: "failed",
          });
        }
        if (scenario === "context")
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "fixture-acp", update: { sessionUpdate: "usage_update", used: 321, size: 1000000 } },
          });
        if (scenario === "reasoning")
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "fixture-acp",
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Lendo o código" },
              },
            },
          });
        reply(id, { stopReason: "end_turn" });
      }
    } else reply(id, {});
  }
}
