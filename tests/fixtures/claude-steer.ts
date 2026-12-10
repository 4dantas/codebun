#!/usr/bin/env bun
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.1.318 (Claude Code fixture)");
  process.exit(0);
}
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
const session_id = "steer-session";
const send = (message: Record<string, unknown>) =>
  process.stdout.write(
    JSON.stringify({ session_id, uuid: crypto.randomUUID(), ...message }) + "\n",
  );
const delta = (text: string) =>
  send({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  });
const result = (queued_turn_count: number, user_message_uuids?: string[]) =>
  send({
    type: "result",
    subtype: "success",
    result: "",
    usage: { input_tokens: 1, output_tokens: 1 },
    total_cost_usd: 0,
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    modelUsage: {},
    permission_denials: [],
    stop_reason: "end_turn",
    queued_turn_count,
    ...(user_message_uuids ? { user_message_uuids } : {}),
  });
let users = 0;
let first: any;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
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
    if (++users === 1) {
      first = message;
      delta("A");
    } else if (first.message.content === "race") {
      result(0, [first.uuid]);
      await new Promise((r) => setTimeout(r, 300));
      delta(`B:${message.message.content}`);
      result(0, [message.uuid]);
    } else {
      result(1);
      await new Promise((r) => setTimeout(r, 300));
      delta(`B:${message.message.content}`);
      result(0);
    }
  }
}
