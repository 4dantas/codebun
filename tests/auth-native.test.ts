import { nativeAuthenticationError } from "../src/adapters/engines/native-authentication";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loginCommand,
  nativeAuthStatus,
  runNativeLogin,
} from "../src/adapters/auth/native";
import {
  AuthenticationRequiredError,
} from "../src/application/authentication";
import { OutcomeUnknownError } from "../src/domain/types";
import type { EngineId } from "../src/domain/types";
import { ClaudeAdapter } from "../src/adapters/engines/claude";
import { NativeRpcError, RpcProcess } from "../src/adapters/engines/rpc";

async function nativeFixture(output: unknown, code = 0, diagnostic = "") {
  const dir = await mkdtemp(join(tmpdir(), "codebun-native-auth-"));
  const executable = join(dir, "native");
  const body = typeof output === "string" ? output : JSON.stringify(output);
  await writeFile(
    executable,
    `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("fixture"); process.exit(0); }\nprocess.stdout.write(${JSON.stringify(body)});\nprocess.stderr.write(${JSON.stringify(diagnostic)});\nprocess.exit(${code});\n`,
  );
  await chmod(executable, 0o755);
  return {
    dir,
    executable,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("native Claude subscription status exposes only recognized account metadata", async () => {
  const fixture = await nativeFixture({
    loggedIn: true,
    authMethod: "claude.ai",
    subscriptionType: "max",
    email: "private@example.com",
    accessToken: "private-access-token",
  });
  try {
    expect(await nativeAuthStatus("claude", fixture.executable)).toEqual({
      authenticated: true,
      auth: "Claude Code · assinatura Max",
      identity: "private@example.com",
      plan: "Max",
    });
    const probe = await new ClaudeAdapter(fixture.executable).probe();
    expect(probe.available).toBe(true);
    expect(probe.authenticated).toBe(true);
    expect(probe.identity).toBe("private@example.com");
    expect(probe.plan).toBe("Max");
    expect(JSON.stringify(probe)).not.toContain("private-access-token");
  } finally {
    await fixture.cleanup();
  }
});

test("unrecognized subscription values and failed native status output are never displayed", async () => {
  for (const subscriptionType of [
    "private@example.com",
    "private-token",
    "constructor",
    "__proto__",
  ]) {
    const fixture = await nativeFixture({
      loggedIn: true,
      authMethod: "claude.ai",
      subscriptionType,
    });
    try {
      expect(await nativeAuthStatus("claude", fixture.executable)).toEqual({
        authenticated: true,
        auth: "Claude Code · assinatura",
      });
    } finally {
      await fixture.cleanup();
    }
  }
  const fixture = await nativeFixture("private-access-token", 1);
  try {
    const status = await nativeAuthStatus("claude", fixture.executable);
    expect(status.authenticated).toBeUndefined();
    expect(status.auth).not.toContain("private");
  } finally {
    await fixture.cleanup();
  }
});

test("logged-out Claude is blocked before the SDK receives work", async () => {
  const fixture = await nativeFixture({ loggedIn: false }, 1);
  try {
    expect(
      (await new ClaudeAdapter(fixture.executable).probe()).authenticated,
    ).toBe(false);
    await expect(
      new ClaudeAdapter(fixture.executable).open(
        {
          actorId: "blocked",
          cwd: fixture.dir,
          originCwd: fixture.dir,
          roots: [fixture.dir],
          instructions: "No work should be sent",
          mode: "code",
        },
        {
          emit() {},
          async ask() {
            return { allow: false };
          },
        },
      ),
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
  } finally {
    await fixture.cleanup();
  }
});

test("Codex status distinguishes confirmed logout from status-command failures", async () => {
  for (const [output, code, diagnostic, authenticated] of [
    ["private-token", 0, "", true],
    ["", 1, "Not logged in", false],
    ["", 1, "Config error: private-token", undefined],
  ] as const) {
    const fixture = await nativeFixture(output, code, diagnostic);
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = fixture.dir;
    try {
      const status = await nativeAuthStatus("codex", fixture.executable);
      expect(status.authenticated).toBe(authenticated);
      expect(status.auth).not.toContain("private");
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      await fixture.cleanup();
    }
  }
  expect(
    (await nativeAuthStatus("antigravity", "/not-an-executable")).authenticated,
  ).toBeUndefined();
});

test("Codex reads only display metadata from auth.json in the configured or default home", async () => {
  const fixture = await nativeFixture("Logged in using ChatGPT");
  const previousCodexHome = process.env.CODEX_HOME;
  const credentials = (claims: unknown) => JSON.stringify({ tokens: {
    id_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.unsigned-fixture`,
    access_token: "private-access-token",
  } });
  try {
    process.env.CODEX_HOME = fixture.dir;
    const configuredPath = join(fixture.dir, "auth.json");
    await writeFile(configuredPath, credentials({
      email: "personal@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
    }));
    const status = await nativeAuthStatus("codex", fixture.executable);
    expect(status).toMatchObject({ authenticated: true, identity: "personal@example.com", plan: "Plus" });
    expect(JSON.stringify(status)).not.toContain("private-access-token");
    for (const malformed of ["bad json", '{"tokens":{"id_token":"bad.%%%.token"}}', '{}']) {
      await writeFile(configuredPath, malformed);
      expect(await nativeAuthStatus("codex", fixture.executable)).toEqual({ authenticated: true, auth: status.auth });
    }
    const defaultDirectory = join(fixture.dir, ".codex");
    await mkdir(defaultDirectory);
    await writeFile(join(defaultDirectory, "auth.json"), credentials({
      "https://api.openai.com/profile": { email: "default@example.com" },
      "https://api.openai.com/auth": { chatgpt_plan_type: "unknown-plan" },
    }));
    const environment = { ...process.env, HOME: fixture.dir, CODEX_HOME: "" };
    const defaultStatus = Bun.spawn([
      process.execPath, "--eval",
      'import { nativeAuthStatus } from "./src/adapters/auth/native"; console.log(JSON.stringify(await nativeAuthStatus("codex", process.argv[1])));',
      fixture.executable,
    ], { cwd: join(import.meta.dir, ".."), env: environment, stdout: "pipe" });
    expect(await defaultStatus.exited).toBe(0);
    expect(await new Response(defaultStatus.stdout).json()).toEqual({
      authenticated: true, auth: status.auth, identity: "default@example.com",
    });
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await fixture.cleanup();
  }
});

test("each engine uses its official native login command", async () => {
  const expected: Record<EngineId, string[]> = {
    codex: ["login"],
    claude: ["auth", "login"],
    antigravity: ["acp", "--login"],
    cursor: ["login"],
    opencode: ["auth", "login"],
  };
  for (const engine of Object.keys(expected) as EngineId[]) {
    expect(loginCommand(engine, "/native/agent")).toEqual({
      command: "/native/agent",
      args: expected[engine],
    });
    const events: string[] = [];
    await runNativeLogin(engine, {
      executable: "/native/agent",
      async execute(command) {
        events.push("execute");
        expect(command).toEqual({
          command: "/native/agent",
          args: expected[engine],
        });
        return 0;
      },
    });
    expect(events).toEqual(["execute"]);
  }
});

test("native login reports a cancellation or an execution failure", async () => {
  for (const exit of [130, 1, "throw"] as const) {
    const events: string[] = [];
    await expect(
      runNativeLogin("claude", {
        async execute() {
          events.push("execute");
          if (exit === "throw") throw new Error("Local fixture failed");
          return exit;
        },
      }),
    ).rejects.toThrow(
      exit === 130
        ? "cancelado"
        : exit === 1
          ? "não foi concluído"
          : "Local fixture failed",
    );
    expect(events).toEqual(["execute"]);
  }
});

test("only native account auth errors suggest agent login", () => {
  for (const engine of ["codex", "claude", "antigravity", "cursor", "opencode", "acp:kimi-code"] as const) {
    for (const message of [
      "Not logged in",
      "Please run /login",
      "OAuth token has expired",
      "Authentication required",
      "unauthenticated",
    ]) {
      expect(nativeAuthenticationError(new Error(message), engine)).toBeInstanceOf(
        AuthenticationRequiredError,
      );
    }
    for (const message of [
      "Invalid API key; please run /login",
      "Quota exceeded; authentication required",
      "Rate limit: login required",
      "Credit balance too low; authentication_error",
      "Usage limit reached; please run /login",
      "MCP server authentication required",
      "Permission denied",
      "Connection timed out",
    ]) {
      expect(nativeAuthenticationError(new Error(message), engine)).toBeUndefined();
    }
    expect(
      nativeAuthenticationError(
        new OutcomeUnknownError(
          "OAuth token expired but native process disconnected",
        ),
        engine,
      ),
    ).toBeUndefined();
  }
  expect(nativeAuthenticationError(
    new NativeRpcError("Authentication required: Your current subscription does not have access to Kimi Code right now.", -32000),
    "acp:kimi-code",
  )).toBeUndefined();
  expect(
    nativeAuthenticationError(
      new NativeRpcError("Native sign-in needed", -32000),
      "antigravity",
    ),
  ).toBeInstanceOf(AuthenticationRequiredError);
  expect(
    nativeAuthenticationError(
      new NativeRpcError("Permission denied", -32001),
      "antigravity",
    ),
  ).toBeUndefined();
});

test("RPC preserves the ACP auth code without exposing credential data", async () => {
  const fixture = await nativeFixture("");
  let rpc: RpcProcess | undefined;
  try {
    await writeFile(
      fixture.executable,
      `#!${process.execPath}\nimport { createInterface } from "node:readline";\nfor await (const line of createInterface({ input: process.stdin })) {\n const request = JSON.parse(line);\n console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Native sign-in needed", data: { token: "private-token", email: "private@example.com" } } }));\n}\n`,
    );
    rpc = new RpcProcess(fixture.executable, [], fixture.dir);
    let failure: unknown;
    try {
      await rpc.request("session/new");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(NativeRpcError);
    expect((failure as NativeRpcError).code).toBe(-32000);
    expect(nativeAuthenticationError(failure, "antigravity")).toBeInstanceOf(
      AuthenticationRequiredError,
    );
    expect(String(failure)).not.toContain("private");
  } finally {
    await rpc?.close();
    await fixture.cleanup();
  }
});
