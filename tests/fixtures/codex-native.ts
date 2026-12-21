#!/usr/bin/env bun
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.164.0 (fixture)");
  process.exit(0);
}
const send = (value: object) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const notify = (method: string, params: object) => send({ method, params });
const main = "th-main";
const sub = "th-sub";
const canAsk = args.includes("features.default_mode_request_user_input=true");
const collab = (tool: string, status: string, extra: object) => ({
  type: "collabAgentToolCall",
  id: `call-${tool}`,
  tool,
  status,
  senderThreadId: main,
  receiverThreadIds: [],
  prompt: null,
  model: null,
  reasoningEffort: null,
  agentsStates: {},
  ...extra,
});
const finish = () => {
  notify("item/completed", {
    threadId: main,
    item: collab("wait", "completed", {
      receiverThreadIds: [sub],
      agentsStates: { [sub]: { status: "completed", message: "No issues found." } },
    }),
  });
  notify("item/agentMessage/delta", { threadId: main, delta: "CODEX_OK" });
  notify("turn/completed", { threadId: main, turn: { id: "turn-main", status: "completed" } });
};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === "ask-1" && !message.method) {
    if (process.argv[2] === "cancel") {
      if (Object.keys(message.result?.answers ?? { none: 1 }).length)
        throw new Error("A cancelled question was answered");
    } else if (message.result?.answers?.q1?.answers?.[0] !== "my own way")
      throw new Error("Question answer was not preserved");
    finish();
    continue;
  }
  const { id, method } = message;
  if (id === undefined) continue;
  const reply = (result: object) => send({ id, result });
  if (method === "account/read") reply({ requiresOpenaiAuth: true, account: { type: "chatgpt" } });
  else if (method === "model/list")
    reply({ data: [{ id: "fixture", model: "fixture", displayName: "Fixture", isDefault: true }] });
  else if (method === "thread/start") reply({ thread: { id: main }, model: "fixture" });
  else if (method === "turn/steer" && message.params.threadId === sub) {
    if (message.params.expectedTurnId !== "turn-sub") throw new Error("Wrong child turn");
    reply({ turnId: "turn-sub" });
    notify("item/completed", {
      threadId: sub,
      item: { type: "agentMessage", text: "Received " + message.params.input[0].text },
    });
    notify("turn/completed", { threadId: sub, turn: { id: "turn-sub", status: "completed" } });
    finish();
  } else if (method === "turn/steer") {
    if (message.params.expectedTurnId !== "turn-main") send({ id, error: { code: -32600, message: "expectedTurnId mismatch" } });
    else {
      reply({ turnId: "turn-main" });
      notify("item/agentMessage/delta", { threadId: main, delta: `STEERED:${message.params.input[0].text}` });
      notify("turn/completed", { threadId: main, turn: { id: "turn-main", status: "completed" } });
    }
  } else if (method === "turn/start" && message.params.input[0].text === "hold") {
    reply({ turn: { id: "turn-main" } });
    notify("turn/started", { threadId: main, turn: { id: "turn-main" } });
    notify("item/agentMessage/delta", { threadId: main, delta: "HELD " });
  } else if (method === "turn/start" && message.params.input[0].text === "Generate an image") {
    reply({ turn: { id: "turn-main" } });
    const image = { type: "imageGeneration", id: "image-1", savedPath: "/tmp/cover #1.png" };
    notify("item/started", { threadId: main, item: { ...image, status: "inProgress" } });
    notify("item/completed", { threadId: main, item: { ...image, status: "failed", savedPath: null } });
    notify("item/completed", { threadId: main, item: { ...image, status: "completed" } });
    notify("turn/completed", { threadId: main, turn: { id: "turn-main", status: "completed" } });
  } else if (method === "turn/start") {
    reply({ turn: { id: "turn-main" } });
    notify("turn/started", { threadId: main, turn: { id: "turn-main" } });
    const prompt = "Review the diff\nCarefully";
    notify("item/started", { threadId: main, item: collab("spawnAgent", "inProgress", { prompt }) });
    notify("item/completed", {
      threadId: main,
      item: collab("spawnAgent", "completed", {
        prompt,
        receiverThreadIds: [sub],
        agentsStates: { [sub]: { status: "pendingInit", message: null } },
      }),
    });
    notify("turn/started", { threadId: sub, turn: { id: "turn-sub" } });
    notify("item/started", {
      threadId: sub,
      item: { type: "commandExecution", id: "cmd-1", command: "bash -lc 'git diff'" },
    });
    if (message.params.input[0].text === "hold child") continue;
    notify("item/agentMessage/delta", { threadId: sub, delta: "SUBAGENT WORDS" });
    notify("turn/completed", { threadId: sub, turn: { id: "turn-sub", status: "completed" } });
    if (!canAsk) finish();
    else
      send({
        id: "ask-1",
        method: "item/tool/requestUserInput",
        params: {
          threadId: main,
          turnId: "turn-main",
          itemId: "input-1",
          isBlocking: true,
          questions: [
            {
              id: "q1",
              header: "Approach",
              question: "Which approach?",
              isOther: true,
              isSecret: false,
              options: [{ label: "Fast", description: "" }, { label: "Safe", description: "" }],
            },
          ],
        },
      });
  } else reply({});
}
