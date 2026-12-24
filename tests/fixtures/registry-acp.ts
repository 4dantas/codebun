import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const [log, ...args] = process.argv.slice(2);
await appendFile(log!, JSON.stringify({ args, greeting: process.env.REGISTRY_FIXTURE_GREETING }) + "\n");
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const sessionId = "registry-session";
const native = args.includes("--acp") || args.includes("acp");
const models = { currentModelId: "local", availableModels: [{ modelId: "local", name: "Local" }] };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: native ? { delete: {} } : {} } } });
  else if (method === "session/new") send({ id, result: native ? { sessionId, models } : { sessionId } });
  else if (method === "session/delete" && params.sessionId === sessionId) {
    await appendFile(log! + ".deleted", sessionId + "\n");
    send({ id, result: {} });
  }
  else if (method === "session/prompt") {
    const authError = process.env.REGISTRY_FIXTURE_AUTH_ERROR;
    if (authError) {
      send({ id, error: { code: -32000, message: authError } });
      continue;
    }
    const prompt = params.prompt.map((part: { text: string }) => part.text).join("");
    const text = `${process.env.REGISTRY_FIXTURE_GREETING ?? "hello"}: ${prompt.split("\n").at(-1)}`;
    send({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    });
    if (native) send({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage_update", used: 35, size: 1000 } },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } });
}
