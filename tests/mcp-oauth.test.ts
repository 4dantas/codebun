import { startFakeProvider } from "./fixtures/mcp-oauth-provider";
import { testManagedMcp } from "../src/adapters/mcp/registry-inspection";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ManagedMcp } from "../src/domain/mcp-registry";
import { activeManagedMcps, listManagedMcps, upsertManagedMcp } from "../src/adapters/mcp/registry";
import type { McpWarning } from "../src/domain/mcp-registry";
import { isCredentialDestination } from "../src/adapters/mcp/oauth/credential-destination";
import { readOAuthCredentials, writeOAuthCredentials } from "../src/adapters/mcp/oauth/credentials";
import { signOutMcpOAuth, startMcpOAuthSignIn } from "../src/adapters/mcp/oauth/sign-in";
import { createMcpRelay } from "../src/adapters/mcp/oauth/relay";
import { t } from "../src/i18n/core";

const SERVER_NAME = "remote";
const CODEBUN = { command: "/opt/codebun/bun", args: ["/opt/codebun/bridge.js"] };
const previousEnvironment = {
  registry: process.env.CODEBUN_REGISTRY_DIR,
  secretStore: process.env.CODEBUN_SECRET_STORE,
};

let registryDirectory = "";
let provider: ReturnType<typeof startFakeProvider>;

async function writeServers(servers: Array<Partial<ManagedMcp>>) {
  const records = servers.map((server) => ({
    name: SERVER_NAME,
    enabled: true,
    scope: "global",
    transport: "http",
    installedAt: "2026-01-01T00:00:00.000Z",
    ...server,
  }));
  await writeFile(join(registryDirectory, "mcps.json"), JSON.stringify(records));
}

const readServers = async (): Promise<ManagedMcp[]> =>
  JSON.parse(await readFile(join(registryDirectory, "mcps.json"), "utf8"));

async function signIn() {
  const signInAttempt = await startMcpOAuthSignIn(SERVER_NAME);
  const authorization = new URL(signInAttempt.authorizationUrl);
  const code = provider.issueCode(signInAttempt.authorizationUrl);
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  const response = await fetch(callback);
  await signInAttempt.completion;
  return { authorization, callback, response };
}

async function connectToRelay() {
  const relay = await createMcpRelay(SERVER_NAME, registryDirectory);
  const [agentSide, relaySide] = InMemoryTransport.createLinkedPair();
  await relay.connect(relaySide);
  const agent = new Client({ name: "agent", version: "1.0.0" });
  await agent.connect(agentSide);
  return agent;
}

beforeEach(async () => {
  registryDirectory = await mkdtemp(join(tmpdir(), "codebun-oauth-"));
  process.env.CODEBUN_REGISTRY_DIR = registryDirectory;
  process.env.CODEBUN_SECRET_STORE = "file";
  provider = startFakeProvider();
  await writeServers([{ url: `${provider.origin}/mcp` }]);
});

afterEach(async () => {
  provider.stop();
  for (const [key, value] of [
    ["CODEBUN_REGISTRY_DIR", previousEnvironment.registry],
    ["CODEBUN_SECRET_STORE", previousEnvironment.secretStore],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(registryDirectory, { recursive: true, force: true });
});

test("sign-in discovers the authorization server, registers a client and sends a PKCE S256 request", async () => {
  const signInAttempt = await startMcpOAuthSignIn(SERVER_NAME);
  const authorization = new URL(signInAttempt.authorizationUrl);
  expect(authorization.origin + authorization.pathname).toBe(`${provider.origin}/authorize`);
  expect(authorization.searchParams.get("scope")).toBe("mcp");
  expect(authorization.searchParams.get("client_id")).toBe("dynamic-client");
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorization.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(authorization.searchParams.get("state")).toBeTruthy();
  expect(authorization.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  expect(provider.registrations[0]?.redirect_uris).toEqual([authorization.searchParams.get("redirect_uri")]);
  await signOutMcpOAuth(SERVER_NAME);
  await expect(signInAttempt.completion).rejects.toThrow(t("mcp.oauthCancelled", { name: SERVER_NAME }));
});

test("a 401 prompts sign-in even when the saved server has no OAuth fields", async () => {
  expect(await testManagedMcp(SERVER_NAME)).toMatchObject({ ok: false, needsSignIn: true });
  expect(provider.registrations).toHaveLength(0);
});

test("a configured scope overrides the bearer challenge", async () => {
  await writeServers([{ url: `${provider.origin}/mcp`, oauth: { scopes: ["custom"] } }]);
  const { authorization } = await signIn();
  expect(authorization.searchParams.get("scope")).toBe("custom");
});

test("a callback cannot save credentials after the server URL changes", async () => {
  const attempt = await startMcpOAuthSignIn(SERVER_NAME);
  const authorization = new URL(attempt.authorizationUrl);
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", provider.issueCode(attempt.authorizationUrl));
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  await writeServers([{ url: "https://other.example.test/mcp" }]);
  expect((await fetch(callback)).status).toBe(500);
  await expect(attempt.completion).rejects.toThrow(t("mcp.oauthCancelled", { name: SERVER_NAME }));
  expect(await readOAuthCredentials(SERVER_NAME)).toEqual({});
});

test("the callback exchanges the code once the state matches and closes the loopback listener", async () => {
  const signInAttempt = await startMcpOAuthSignIn(SERVER_NAME);
  const authorization = new URL(signInAttempt.authorizationUrl);
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", provider.issueCode(signInAttempt.authorizationUrl));
  callback.searchParams.set("state", "forged-state");
  expect((await fetch(callback)).status).toBe(400);
  expect(provider.tokenRequests).toHaveLength(0);

  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  expect((await fetch(callback)).status).toBe(200);
  await signInAttempt.completion;

  expect(provider.tokenRequests[0]).toMatchObject({ grant_type: "authorization_code", client_id: "dynamic-client" });
  const credentials = await readOAuthCredentials(SERVER_NAME);
  expect(credentials).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1", clientId: "dynamic-client" });
  expect(Number(credentials.expiresAt)).toBeGreaterThan(Date.now());
  expect((await readServers())[0]?.oauth).toEqual({});
  const storedAccounts = Object.keys(JSON.parse(await readFile(join(registryDirectory, "secrets.json"), "utf8")));
  expect(storedAccounts.sort()).toEqual(
    ["accessToken", "clientId", "expiresAt", "refreshToken"].map((key) => `mcp/${SERVER_NAME}/oauth/${key}`),
  );
  await expect(fetch(callback)).rejects.toThrow();
});

test("a sign-in nobody finishes times out and frees the listener", async () => {
  const signInAttempt = await startMcpOAuthSignIn(SERVER_NAME, 30);
  await expect(signInAttempt.completion).rejects.toThrow(t("mcp.oauthTimeout", { name: SERVER_NAME }));
  const redirectUri = new URL(signInAttempt.authorizationUrl).searchParams.get("redirect_uri")!;
  await expect(fetch(redirectUri)).rejects.toThrow();
});

test("credentials only go to https or to plain http on this machine", async () => {
  expect(isCredentialDestination("https://mcp.example.com/mcp")).toBe(true);
  expect(isCredentialDestination("http://127.0.0.1:3000/mcp")).toBe(true);
  expect(isCredentialDestination("http://localhost:3000/mcp")).toBe(true);
  expect(isCredentialDestination("http://[::1]:3000/mcp")).toBe(true);
  expect(isCredentialDestination("http://mcp.example.com/mcp")).toBe(false);
  expect(isCredentialDestination("https://user:pass@mcp.example.com/mcp")).toBe(false);
  await writeServers([{ url: "http://mcp.example.com/mcp" }]);
  await expect(startMcpOAuthSignIn(SERVER_NAME)).rejects.toThrow(t("mcp.oauthInsecureUrl"));
  await expect(createMcpRelay(SERVER_NAME, registryDirectory)).rejects.toThrow(t("mcp.oauthInsecureUrl"));
});

test("a signed-in server reaches sessions as the stdio relay and never carries the token", async () => {
  await signIn();
  const warnings: McpWarning[] = [];
  const sessionServers = await activeManagedMcps(registryDirectory, {
    onWarning: (warning) => warnings.push(warning),
    projectPath: registryDirectory,
    codebun: CODEBUN,
  });
  expect(sessionServers[SERVER_NAME]).toEqual({
    type: "stdio",
    command: CODEBUN.command,
    args: [...CODEBUN.args, "mcp-relay", SERVER_NAME],
    env: { CODEBUN_REGISTRY_DIR: registryDirectory, CODEBUN_SECRET_STORE: "file" },
  });
  expect(JSON.stringify(sessionServers)).not.toContain("access-1");
  expect(warnings).toEqual([]);
});

test("a server that needs sign-in is left out of the session with one warning", async () => {
  await writeServers([{ url: `${provider.origin}/mcp`, oauth: {} }]);
  const warnings: McpWarning[] = [];
  expect(await activeManagedMcps(registryDirectory, {
    onWarning: (warning) => warnings.push(warning),
    projectPath: registryDirectory,
    codebun: CODEBUN,
  })).toEqual({});
  expect(warnings.map((warning) => warning.message)).toEqual([
    t("mcp.signInRequired", { name: SERVER_NAME }),
  ]);
});

test.if(process.platform === "linux")("a relay inherits only the registry and desktop keychain settings", async () => {
  await signIn();
  const settings = {
    CODEBUN_REGISTRY_DIR: registryDirectory,
    CODEBUN_SECRET_STORE: "keychain",
    XDG_RUNTIME_DIR: registryDirectory,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${registryDirectory}/bus`,
  };
  const environment = { ...settings, PATH: registryDirectory, PRIVATE_TEST_SECRET: "hidden" };
  const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, environment);
    const configs = await activeManagedMcps(registryDirectory, { projectPath: registryDirectory, codebun: CODEBUN });
    expect(configs[SERVER_NAME]?.env).toEqual(settings);
  } finally {
    for (const [key, setting] of previous) {
      if (setting === undefined) delete process.env[key];
      else process.env[key] = setting;
    }
  }
});

test("a fresh stdio relay finds the saved login with a filtered agent environment", async () => {
  await signIn();
  const command = process.execPath;
  const args = [join(import.meta.dir, "../desktop/src/host/bridge.ts")];
  const configs = await activeManagedMcps(registryDirectory, { projectPath: registryDirectory, codebun: { command, args } });
  const relay = configs[SERVER_NAME]!;
  for (const session of ["first", "resumed"]) {
    const agent = new Client({ name: session, version: "1" });
    try {
      await agent.connect(new StdioClientTransport({ command: relay.command!, args: relay.args, env: relay.env }));
      expect((await agent.listTools()).tools.map((tool) => tool.name)).toEqual(["echo"]);
    } finally {
      await agent.close();
    }
  }
  expect(provider.registrations).toHaveLength(1);
});

test("the relay reinitializes a terminated HTTP session without a new sign-in", async () => {
  provider.isStateful = true;
  await signIn();
  const agent = await connectToRelay();
  try {
    expect((await agent.listTools()).tools).toHaveLength(1);
    provider.sessions.clear();
    const called = await agent.callTool({ name: "echo", arguments: {} });
    expect(called.content).toEqual([{ type: "text", text: "echoed" }]);
    expect(provider.initializations).toBe(2);
    expect(provider.registrations).toHaveLength(1);
    expect(provider.tokenRequests).toHaveLength(1);
  } finally {
    await agent.close();
  }
});

test("the relay keeps a token without a refresh token until it actually expires", async () => {
  await signIn();
  await writeOAuthCredentials(SERVER_NAME, { refreshToken: undefined, expiresAt: String(Date.now() + 60_000) });
  const agent = await connectToRelay();
  try {
    expect((await agent.listTools()).tools).toHaveLength(1);
    await writeOAuthCredentials(SERVER_NAME, { expiresAt: String(Date.now() - 1) });
    await expect(agent.listTools()).rejects.toThrow(t("mcp.signInRequired", { name: SERVER_NAME }));
  } finally {
    await agent.close();
  }
});

test("the relay adds the bearer token only on the upstream hop and forwards tools", async () => {
  await signIn();
  const agent = await connectToRelay();
  expect((await agent.listTools()).tools.map((tool) => tool.name)).toEqual(["echo"]);
  const called = await agent.callTool({ name: "echo", arguments: {} });
  expect(called.content).toEqual([{ type: "text", text: "echoed" }]);
  expect(provider.upstreamAuthorizations.filter(Boolean).every((header) => header === "Bearer access-1")).toBe(true);
  await agent.close();
});

test("the relay refreshes a token that expires within five minutes before forwarding", async () => {
  await signIn();
  await writeOAuthCredentials(SERVER_NAME, { expiresAt: String(Date.now() + 60_000) });
  const agent = await connectToRelay();
  await Promise.all([agent.listTools(), agent.listTools()]);
  expect(provider.tokenRequests.filter((form) => form.grant_type === "refresh_token")).toHaveLength(1);
  expect(provider.tokenRequests.at(-1)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1" });
  expect(provider.upstreamAuthorizations.at(-1)).toBe("Bearer access-2");
  expect(await readOAuthCredentials(SERVER_NAME)).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
  await agent.close();
});

test("the registry connection test renews the same saved login as the relay", async () => {
  await signIn();
  await writeOAuthCredentials(SERVER_NAME, { expiresAt: String(Date.now() - 1) });
  provider.validAccessTokens.clear();
  expect(await testManagedMcp(SERVER_NAME)).toMatchObject({ ok: true, tools: [{ name: "echo" }] });
  expect(provider.tokenRequests.at(-1)?.grant_type).toBe("refresh_token");
  expect((await readOAuthCredentials(SERVER_NAME)).accessToken).toBe("access-2");
  await writeOAuthCredentials(SERVER_NAME, { refreshToken: "revoked", expiresAt: String(Date.now() - 1) });
  expect(await testManagedMcp(SERVER_NAME)).toMatchObject({ ok: false, needsSignIn: true });
});

test("the relay refreshes after the upstream answers 401", async () => {
  await signIn();
  provider.validAccessTokens.delete("access-1");
  const agent = await connectToRelay();
  expect((await agent.listTools()).tools).toHaveLength(1);
  expect(provider.tokenRequests.at(-1)?.grant_type).toBe("refresh_token");
  expect(provider.upstreamAuthorizations.at(-1)).toBe("Bearer access-2");
  await agent.close();
});

test("without a usable token the relay answers that the server needs sign-in", async () => {
  const agent = await connectToRelay();
  await expect(agent.listTools()).rejects.toThrow(t("mcp.signInRequired", { name: SERVER_NAME }));
  await agent.close();
});

test("signing out removes the stored tokens", async () => {
  await signIn();
  await signOutMcpOAuth(SERVER_NAME);
  expect(await readOAuthCredentials(SERVER_NAME)).toEqual({});
  expect(await activeManagedMcps(registryDirectory, { projectPath: registryDirectory, codebun: CODEBUN })).toEqual({});
});

test("signing out stops a relay that is already running", async () => {
  await signIn();
  const agent = await connectToRelay();
  expect((await agent.listTools()).tools.map((tool) => tool.name)).toEqual(["echo"]);
  await signOutMcpOAuth(SERVER_NAME);
  await expect(agent.listTools()).rejects.toThrow(t("mcp.signInRequired", { name: SERVER_NAME }));
  expect(await readOAuthCredentials(SERVER_NAME)).toEqual({});
  await agent.close();
});

test("an expired access token without a refresh token needs sign-in again", async () => {
  await writeServers([{ url: `${provider.origin}/mcp`, oauth: {} }]);
  await writeOAuthCredentials(SERVER_NAME, { accessToken: "stale", expiresAt: String(Date.now() - 1000) });
  const warnings: McpWarning[] = [];
  expect(await activeManagedMcps(registryDirectory, {
    onWarning: (warning) => warnings.push(warning),
    projectPath: registryDirectory,
    codebun: CODEBUN,
  })).toEqual({});
  expect(warnings.map((warning) => warning.message)).toEqual([t("mcp.signInRequired", { name: SERVER_NAME })]);
});

test("pointing a signed-in server at another URL drops its tokens", async () => {
  await signIn();
  const [server] = await listManagedMcps();
  await upsertManagedMcp({ ...server!, url: "https://other.example.test/mcp" });
  expect(await readOAuthCredentials(SERVER_NAME)).toEqual({});
});
