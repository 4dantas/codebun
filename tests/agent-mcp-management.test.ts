import { expect, spyOn, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ControlServer } from "../src/adapters/mcp/control";
import { activeManagedMcps, listManagedMcps } from "../src/adapters/mcp/registry";
import { secretStore, secretsFile } from "../src/adapters/mcp/secret-store";
import type { Actor } from "../src/application/coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createCoordinator } from "../src/composition/local-coordinator";
import { fakeAdapters, fixture, until } from "./helpers";

const SECRET = "  PRIVATE_MCP_TEST_CREDENTIAL  ";
const TOOL_TIMEOUT_MS = 15_000;

async function startMcpFixture() {
  const sandbox = await fixture();
  const registryDirectory = process.env.CODEBUN_REGISTRY_DIR;
  const secretBackend = process.env.CODEBUN_SECRET_STORE;
  process.env.CODEBUN_REGISTRY_DIR = join(sandbox.directory, "registry");
  process.env.CODEBUN_SECRET_STORE = "file";
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const server = new ControlServer(core, { command: process.execPath, args: [resolve("src/cli.ts")] });
  const clients: Client[] = [];
  await server.start();

  async function connect(actor: Actor) {
    const client = new Client({ name: "mcp-management-fixture", version: "1" });
    clients.push(client);
    const bridge = core.bridgeFor!(actor);
    await client.connect(new StdioClientTransport({ ...bridge, env: { ...bridge.env, CODEBUN_CONTROL_ENGINE: "claude" }, stderr: "pipe" }));
    return client;
  }

  async function requestSecret(client: Client) {
    const request = client.callTool({
      name: "request_secret",
      arguments: { label: "API token", purpose: "Connect to the MCP server" },
    });
    await until(() => core.permissions.length === 1);
    return { pending: core.permissions[0]!, request };
  }

  async function close() {
    await Promise.all(clients.map((client) => client.close()));
    await core.shutdown();
    await server.close();
    if (registryDirectory === undefined) delete process.env.CODEBUN_REGISTRY_DIR;
    else process.env.CODEBUN_REGISTRY_DIR = registryDirectory;
    if (secretBackend === undefined) delete process.env.CODEBUN_SECRET_STORE;
    else process.env.CODEBUN_SECRET_STORE = secretBackend;
    await sandbox.cleanup();
  }

  return { core, adapters, close, connect, requestSecret };
}

function toolText(reply: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = reply.content as { type: string; text: string }[];
  expect(content[0]?.type).toBe("text");
  return content[0]!.text;
}

async function issueReference(harness: Awaited<ReturnType<typeof startMcpFixture>>, client: Client) {
  const { pending, request } = await harness.requestSecret(client);
  expect(pending.kind).toBe("secret");
  expect(harness.core.store.pendingPermissions(harness.core.conversation.id)).toEqual([]);
  harness.core.answer(pending.id, { allow: true, secret: SECRET });
  const reply = await request;
  const text = toolText(reply);
  expect(text).not.toContain(SECRET.trim());
  expect(reply.isError).not.toBe(true);
  const { reference } = JSON.parse(text) as { reference: string };
  expect(reference).toMatch(/^secret-ref:[0-9a-f-]{36}$/);
  return { reference, account: reference.replace("secret-ref:", "request/") };
}

test("a delegate configures an MCP server with a private one-use secret and announces its addition and removal", async () => {
  const harness = await startMcpFixture();
  const { core } = harness;
  try {
    harness.adapters.claude.hold = true;
    const task = await core.spawn(core.main.id, { name: "Iris", engine: "claude", prompt: "Configure the MCP server" });
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    const client = await harness.connect(core.actor(task.id));
    const { reference, account } = await issueReference(harness, client);
    expect(await secretStore().read(account)).toBe(SECRET);
    expect((await stat(secretsFile())).mode & 0o777).toBe(0o600);

    const save = (name: string) => client.callTool({
      name: "update_mcp_server",
      arguments: { name, scope: "project", command: "example-server", env: { API_KEY: reference } },
    });
    const saved = await save("linear");
    expect(saved.isError).not.toBe(true);
    expect(JSON.parse(toolText(saved))).toEqual({ name: "linear", enabled: true });
    const cwd = harness.adapters.claude.sessions[0]!.options.cwd;
    expect((await listManagedMcps())[0]).toMatchObject({ scope: "project", projectPath: cwd });
    expect((await activeManagedMcps(cwd)).linear).toMatchObject({ env: { API_KEY: SECRET } });
    expect(await secretStore().read(account)).toBeUndefined();

    const reused = await save("another");
    expect(reused.isError).toBe(true);
    expect(toolText(reused)).toMatch(/referência|reference/);
    const registryText = await readFile(join(process.env.CODEBUN_REGISTRY_DIR!, "mcps.json"), "utf8");
    expect(registryText).not.toContain(SECRET.trim());
    const switched = await client.callTool({ name: "update_mcp_server", arguments: { name: "linear", url: "https://mcp.example.test" } });
    expect(switched.isError).not.toBe(true);
    const httpServer = (await listManagedMcps())[0]!;
    expect(httpServer).toMatchObject({ transport: "http", url: "https://mcp.example.test" });
    expect(httpServer.command).toBeUndefined();
    expect(httpServer.env).toBeUndefined();
    const toggle = await client.callTool({ name: "update_mcp_server", arguments: { name: "linear", enabled: false } });
    expect(JSON.parse(toolText(toggle))).toEqual({ name: "linear", enabled: false });
    const removed = await client.callTool({ name: "update_mcp_server", arguments: { name: "linear", remove: true } });
    expect(JSON.parse(toolText(removed))).toEqual({ name: "linear", removed: true });
    expect(await listManagedMcps()).toEqual([]);

    const transcript = core.messages();
    const systemLines = transcript.filter((message) => message.role === "system").map((message) => message.text);
    expect(systemLines).toContainEqual(expect.stringMatching(/Iris (adicionou o servidor MCP|added the MCP server) linear/));
    expect(systemLines).toContainEqual(expect.stringMatching(/Iris (removeu o servidor MCP|removed the MCP server) linear/));
    expect(JSON.stringify(transcript)).not.toContain(SECRET.trim());
    expect(core.store.db.serialize().includes(SECRET.trim())).toBe(false);
  } finally {
    await harness.close();
  }
}, TOOL_TIMEOUT_MS);

test("a failed MCP upsert preserves the secret for a retry and only one concurrent save can consume it", async () => {
  const harness = await startMcpFixture();
  try {
    const client = await harness.connect(harness.core.main);
    const { reference, account } = await issueReference(harness, client);
    const save = (name: string, url: string) => client.callTool({
      name: "update_mcp_server",
      arguments: { name, url, headers: { Authorization: reference } },
    });
    const failed = await save("linear", "file:///tmp/mcp");
    expect(failed.isError).toBe(true);
    expect(toolText(failed)).toMatch(/HTTP/);
    expect(await listManagedMcps()).toEqual([]);
    expect(await secretStore().read(account)).toBe(SECRET);

    const replies = await Promise.all([
      save("linear", "http://127.0.0.1/mcp"),
      save("other", "http://127.0.0.1/mcp"),
    ]);
    const rejected = replies.filter((reply) => reply.isError);
    expect(rejected).toHaveLength(1);
    expect(toolText(rejected[0]!)).toMatch(/referência|reference/);
    const servers = await listManagedMcps();
    expect(servers).toHaveLength(1);
    expect((await activeManagedMcps())[servers[0]!.name]).toMatchObject({ headers: { Authorization: SECRET } });
    expect(await secretStore().read(account)).toBeUndefined();
  } finally {
    await harness.close();
  }
}, TOOL_TIMEOUT_MS);

test("the principal cannot redeem a secret after 30 minutes and a declined card returns an error", async () => {
  const harness = await startMcpFixture();
  try {
    const client = await harness.connect(harness.core.main);
    const { pending, request } = await harness.requestSecret(client);
    harness.core.answer(pending.id, { allow: false });
    const declined = await request;
    expect(declined.isError).toBe(true);
    expect(toolText(declined)).toMatch(/recusou|declined/);

    const { reference, account } = await issueReference(harness, client);
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 60_000);
    try {
      const expired = await client.callTool({
        name: "update_mcp_server",
        arguments: { name: "linear", url: "http://127.0.0.1/mcp", headers: { Authorization: reference } },
      });
      expect(expired.isError).toBe(true);
      expect(toolText(expired)).toMatch(/expirou|expired/);
      expect(await secretStore().read(account)).toBeUndefined();
      expect(await listManagedMcps()).toEqual([]);
    } finally {
      clock.mockRestore();
    }

    for (const arguments_ of [
      { name: "codebun", command: "example-server" },
      { name: " codebun-proxy ", remove: true },
      { name: "codebun", enabled: true },
    ]) {
      const reserved = await client.callTool({ name: "update_mcp_server", arguments: arguments_ });
      expect(reserved.isError).toBe(true);
      expect(toolText(reserved)).toMatch(/reservado|Reserved/);
    }
  } finally {
    await harness.close();
  }
}, TOOL_TIMEOUT_MS);
