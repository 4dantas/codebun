import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const [log, ...args] = process.argv.slice(2);
await appendFile(log!, JSON.stringify({ args, greeting: process.env.REGISTRY_FIXTURE_GREETING }) + "\n");
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const sessionId = "registry-session";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt") {
    const prompt = params.prompt.map((part: { text: string }) => part.text).join("");
    const text = `${process.env.REGISTRY_FIXTURE_GREETING ?? "hello"}: ${prompt.split("\n").at(-1)}`;
    send({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } });
}
