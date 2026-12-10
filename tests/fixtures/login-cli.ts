#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const marker = process.env.CODEBUN_LOGIN_FIXTURE_MARKER;
if (!marker) throw new Error("CODEBUN_LOGIN_FIXTURE_MARKER is required");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("2.1.318 (CodeBun login fixture)");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  const loggedIn = existsSync(marker);
  console.log(
    JSON.stringify({
      loggedIn,
      authMethod: loggedIn ? "claude.ai" : null,
      subscriptionType: loggedIn ? "max" : null,
    }),
  );
  process.exit(loggedIn ? 0 : 1);
}
if (args[0] === "login" && args[1] === "status") {
  console.log("Logged in using fixture");
  process.exit(0);
}
if (args[0] === "app-server") {
  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const line of input) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    let result: unknown;
    switch (request.method) {
      case "initialize":
        result = { capabilities: {} };
        break;
      case "account/read":
        result = { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
        break;
      case "model/list":
        result = {
          data: [
            {
              id: "fixture-codex",
              model: "fixture-codex",
              displayName: "Codex fixture",
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
            },
          ],
          nextCursor: null,
        };
        break;
      case "thread/start":
      case "thread/resume":
        result = {
          thread: { id: "codex-login-fixture" },
          model: "fixture-codex",
          reasoningEffort: "medium",
        };
        break;
      default:
        console.log(
          JSON.stringify({
            id: request.id,
            error: {
              code: -32601,
              message: "Local login fixture does not run model turns",
            },
          }),
        );
        continue;
    }
    console.log(JSON.stringify({ id: request.id, result }));
  }
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  console.log("LOGIN_FIXTURE_READY");
  const reader = createInterface({ input: process.stdin, terminal: false });
  for await (const line of reader) {
    if (line !== "CODEBUN_DUMMY_SECRET") process.exit(2);
    writeFileSync(
      marker,
      JSON.stringify({ inputReceived: true, tty: !!process.stdin.isTTY }),
    );
    console.log("LOGIN_FIXTURE_OK");
    process.exit(0);
  }
  process.exit(3);
}
await import("./claude-wire");
