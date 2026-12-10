import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const [log, scenario, ...args] = process.argv.slice(2);
const record = (data: unknown) => appendFile(log!, JSON.stringify(data) + "\n");
await record({ args, pid: process.pid });
if (args[0] === "--version") {
  console.log("2026.01.23 (offline fixture)");
  process.exit(0);
}
if (args[0] === "status") {
  if (scenario === "status-hang") {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (scenario === "status-unknown") {
    console.error("Configuration could not be read");
    process.exit(1);
  }
  console.log(
    scenario === "signed-in"
      ? "Logged in as offline@example.test"
      : "Not logged in",
  );
  process.exit(scenario === "signed-in" ? 0 : 1);
}
if (args[0] === "--list-models") {
  if (scenario === "model-modes-no-cli") process.exit(1);
  console.log("\u001b[2K\u001b[GAvailable models\n");
  console.log("auto - Auto  (current, default)");
  console.log("cursor-focused - Cursor Focused");
  console.log("cursor-long-thinking-high- Cursor Long Thinking (Preview)");
  console.log("                          with extra context");
  console.log("\nTip: use --model <id> to switch.");
  process.exit(0);
}
if (args.at(-1) !== "acp") process.exit(2);
const send = (data: unknown) =>
  process.stdout.write(JSON.stringify(data) + "\n");
const reply = (id: unknown, result: unknown) =>
  send({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, code: number, message: string) =>
  send({ jsonrpc: "2.0", id, error: { code, message } });
const update = (value: object) =>
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "cursor-session", update: value },
  });
const selected = args.includes("--model")
  ? args[args.indexOf("--model") + 1]
  : "cursor-default";
let fsCalls: { method: string; params: object }[] = [];
let fsAnswers: unknown[] = [];
let initialized = false;
let authenticated = false;
let prompt: number | undefined;
let model = selected;
let effort = "low";
let context = "300k";
const parameters = () => [
  { id: "thinking", category: "thought_level", type: "select", currentValue: "true", options: [{ value: "true" }, { value: "false" }] },
  { id: "context", category: "model_config", type: "select", currentValue: context, options: [{ value: "1m" }, { value: "300k" }] },
  { id: "reasoning", category: "thought_level", type: "select", currentValue: effort, options: [{ value: "low" }, { value: "extra-high" }] },
];
const config = () => [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: model,
    options: ["cursor-default", "cursor-focused"].map((value) => ({
      value,
      name: value,
    })),
  },
  ...(scenario === "parameters" ? parameters() : [{
    id: "reasoning_effort",
    category: "reasoning_effort",
    type: "select",
    currentValue: effort,
    options: ["low", "high"].map((value) => ({ value, name: value })),
  }]),
];
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  await record({ message });
  const { id, method, params } = message;
  if (method === "initialize") {
    initialized = true;
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: scenario === "resume",
        mcpCapabilities: { http: scenario === "http" },
      },
      authMethods: [{ id: "cursor_login", name: "Cursor login" }],
    });
  } else if (method === "authenticate") {
    if (!initialized || params.methodId !== "cursor_login")
      fail(id, -32602, "Invalid authentication flow");
    else if (scenario === "auth") fail(id, -32000, "Authentication required");
    else {
      authenticated = true;
      reply(id, {});
    }
  } else if (method === "session/new" || method === "session/load") {
    if (!authenticated) fail(id, -32000, "Not logged in");
    else if (method === "session/load" && scenario !== "resume")
      fail(id, -32601, "Method not found");
    else if (scenario.startsWith("model-modes"))
      reply(id, {
        sessionId: "cursor-session",
        modes: {
          currentModeId:
            args.includes("--model") && selected !== "auto"
              ? selected
              : "default",
          availableModes: [
            { id: "default", name: "auto" },
            {
              id: "cursor-focused",
              name: "cursor-focused",
              description: "Focused edits",
            },
            {
              id: "cursor-long-thinking-high",
              name: "cursor-long-thinking-high",
            },
          ],
        },
      });
    else if (scenario === "empty-models")
      reply(id, { sessionId: "cursor-session", configOptions: [] });
    else
      reply(id, {
        sessionId: "cursor-session",
        modes: {
          availableModes: [
            { id: "agent", name: "Agent" },
            ...(scenario === "plan" ? [{ id: "plan", name: "Plan" }] : []),
          ],
        },
        models: {
          currentModelId: model,
          availableModels: [
            { modelId: "cursor-default", name: "Cursor default" },
            { modelId: "cursor-focused", name: "Cursor focused" },
          ],
        },
        ...(["config", "parameters"].includes(scenario!) ? { configOptions: config() } : {}),
      });
  } else if (method === "session/set_mode") reply(id, {});
  else if (method === "cursor/list_available_models" && scenario === "parameters") {
    reply(id, { models: ["cursor-default", "cursor-focused"].map(value => ({ value, name: value, configOptions: parameters() })) });
  } else if (method === "session/set_config_option" && ["config", "parameters"].includes(scenario!)) {
    if (params.configId === "model") model = params.value;
    else if (params.configId === "context") context = params.value;
    else effort = params.value;
    reply(id, { configOptions: config() });
  } else if (method === "session/prompt") {
    if (scenario === "prompt-auth") {
      fail(id, -32000, "Authentication required");
      continue;
    }
    prompt = id;
    if (params.prompt[0].text.includes("WAIT_FOR_CANCEL")) continue;
    const fs = params.prompt[0].text.indexOf("FS:");
    if (scenario === "fs" && fs >= 0) {
      fsCalls = JSON.parse(params.prompt[0].text.slice(fs + 3));
      fsAnswers = [];
      send({ jsonrpc: "2.0", id: "fs-0", method: fsCalls[0].method, params: { sessionId: "cursor-session", ...fsCalls[0].params } });
      continue;
    }
    update({
      sessionUpdate: "tool_call",
      toolCallId: "read-source",
      title: "Read src/example.ts",
      kind: "read",
      status: "in_progress",
      locations: [{ path: "src/example.ts" }],
    });
    send({
      jsonrpc: "2.0",
      id: "permission",
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "allow-once", kind: "allow_once" },
          { optionId: "reject-once", kind: "reject_once" },
        ],
      },
    });
  } else if (typeof id === "string" && id.startsWith("fs-") && !method) {
    fsAnswers.push(message.error ? { error: message.error } : { result: message.result });
    const next = fsCalls[fsAnswers.length];
    if (next)
      send({ jsonrpc: "2.0", id: `fs-${fsAnswers.length}`, method: next.method, params: { sessionId: "cursor-session", ...next.params } });
    else {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(fsAnswers) } });
      reply(prompt, { stopReason: "end_turn" });
      prompt = undefined;
    }
  } else if (id === "permission" && message.result) {
    if (message.result.outcome.optionId !== "allow-once") {
      fail(prompt, -32603, "Permission was not answered");
      continue;
    }
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "read-source",
      status: "completed",
    });
    update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Checking the source" },
    });
    for (const text of ["CURSOR_", "OK"])
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    reply(prompt, { stopReason: "end_turn" });
    prompt = undefined;
  } else if (method === "session/cancel") {
    reply(prompt, { stopReason: "cancelled" });
    prompt = undefined;
  } else if (method) fail(id, -32601, "Method not found");
}
