import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const [log, command] = process.argv.slice(2);
if (command === "--version") {
  console.log("opencode v2.5.1");
  process.exit(0);
}
if (command === "models") {
  console.log("local/small\nlocal/large");
  process.exit(0);
}
if (command === "stats") {
  if (!process.argv.slice(4).includes("--json")) process.exit(1);
  console.log(JSON.stringify({
    range: { from: 1767236400000, to: 1797436353378 },
    sessions: 2,
    subagents: 0,
    prompts: 4,
    steps: 136,
    tokens: { input: 1030015, output: 33678, reasoning: 77261, cache: { read: 11351296, write: 0 } },
    cost: 0,
    activeDays: 1,
    streak: 1,
    models: [],
  }));
  process.exit(0);
}
if (command !== "acp" || !log) process.exit(1);
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const choices = (category: string, names: string[]) => ({
  id: category, category, type: "select", currentValue: names[0], options: names.map(name => ({ value: name, name })),
});
const configOptions = [choices("model", ["local/small", "local/large"]), choices("mode", ["build", "plan"])];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  await appendFile(log, line + "\n");
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {
      loadSession: true, sessionCapabilities: { resume: {}, additionalDirectories: {} }, mcpCapabilities: { http: true },
    } } });
  } else if (method === "session/new" || method === "session/resume") {
    send({ id, result: { sessionId: params.sessionId ?? "test-session", configOptions } });
  } else if (method === "session/set_config_option") {
    const option = configOptions.find(option => option.id === params.configId);
    if (option) option.currentValue = params.value;
    send({ id, result: { configOptions } });
  } else if (method === "session/prompt") {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "received" } };
    send({ method: "session/update", params: { sessionId: params.sessionId, update } });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) send({ id, error: { code: -32601, message: method } });
}
