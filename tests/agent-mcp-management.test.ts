import { resolveManagedMcp } from "../src/adapters/mcp/registry-resolution";
import { mockSystemSecrets } from "./private-device";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ControlServer } from "../src/adapters/mcp/control";
import { listNamedSecrets, namedSecretsFile, removeNamedSecret } from "../src/adapters/mcp/named-secrets";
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
    await client.connect(
      new StdioClientTransport({
        ...bridge,
        env: { ...bridge.env, CODEBUN_CONTROL_ENGINE: "claude" },
        stderr: "pipe",
      }),
    );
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

  return { core, adapters, close, connect, requestSecret, repo: sandbox.repo };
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

test(
  "a delegate configures an MCP server with a private one-use secret and announces its addition and removal",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      harness.adapters.claude.hold = true;
      const task = await core.spawn(core.main.id, {
        name: "Iris",
        engine: "claude",
        prompt: "Configure the MCP server",
      });
      await until(() => !!harness.adapters.claude.sessions[0]?.wait);
      const client = await harness.connect(core.actor(task.id));
      const { reference, account } = await issueReference(harness, client);
      expect(await secretStore().read(account)).toBeUndefined();
      expect(await Bun.file(secretsFile()).exists()).toBe(false);

      const save = (name: string) =>
        client.callTool({
          name: "update_mcp_server",
          arguments: { name, scope: "project", command: "example-server", env: { API_KEY: reference } },
        });
      const saving = save("linear");
      await until(() => !!core.permissions[0]?.privateUse);
      const approval = core.permissions[0]!;
      expect(approval.privateUse?.destination).toContain("example-server");
      expect(approval.privateUse?.hasReference).toBe(true);
      expect(JSON.stringify(approval)).not.toContain(SECRET.trim());
      core.answer(approval.id, { allow: true, secretMode: "device" });
      const saved = await saving;
      expect(saved.isError).not.toBe(true);
      expect(JSON.parse(toolText(saved))).toEqual({ name: "linear", enabled: true });
      const cwd = harness.adapters.claude.sessions[0]!.options.cwd;
      expect((await listManagedMcps())[0]).toMatchObject({ scope: "project", projectPath: cwd });
      expect((await activeManagedMcps(cwd)).linear).toBeUndefined();
      expect((await resolveManagedMcp((await listManagedMcps())[0]!, cwd)).config).toMatchObject({
        env: { API_KEY: SECRET },
      });
      expect(await secretStore().read(account)).toBeUndefined();

      const reused = await save("another");
      expect(reused.isError).toBe(true);
      expect(toolText(reused)).toMatch(/referência|reference/);
      const registryText = await readFile(join(process.env.CODEBUN_REGISTRY_DIR!, "mcps.json"), "utf8");
      expect(registryText).not.toContain(SECRET.trim());
      expect(device.credentials.size).toBe(1);
      expect(await Bun.file(secretsFile()).exists()).toBe(false);
      const retargeted = await client.callTool({
        name: "update_mcp_server",
        arguments: { name: "linear", command: "other" },
      });
      expect(retargeted.isError).toBe(true);
      const switched = await client.callTool({
        name: "update_mcp_server",
        arguments: { name: "linear", url: "https://mcp.example.test" },
      });
      expect(switched.isError).not.toBe(true);
      expect(device.credentials.size).toBe(0);
      const httpServer = (await listManagedMcps())[0]!;
      expect(httpServer).toMatchObject({ transport: "http", url: "https://mcp.example.test" });
      expect(httpServer.command).toBeUndefined();
      expect(httpServer.env).toBeUndefined();
      const toggle = await client.callTool({
        name: "update_mcp_server",
        arguments: { name: "linear", enabled: false },
      });
      expect(JSON.parse(toolText(toggle))).toEqual({ name: "linear", enabled: false });
      const removed = await client.callTool({
        name: "update_mcp_server",
        arguments: { name: "linear", remove: true },
      });
      expect(JSON.parse(toolText(removed))).toEqual({ name: "linear", removed: true });
      expect(await listManagedMcps()).toEqual([]);

      const transcript = core.messages();
      const systemLines = transcript
        .filter((message) => message.role === "system")
        .map((message) => message.text);
      expect(systemLines).toContainEqual(
        expect.stringMatching(/Iris (adicionou o servidor MCP|added the MCP server) linear/),
      );
      expect(systemLines).toContainEqual(
        expect.stringMatching(/Iris (removeu o servidor MCP|removed the MCP server) linear/),
      );
      expect(JSON.stringify(transcript)).not.toContain(SECRET.trim());
      expect(core.store.db.serialize().includes(SECRET.trim())).toBe(false);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "a failed MCP upsert preserves the secret for a retry and only one concurrent save can consume it",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    try {
      const client = await harness.connect(harness.core.main);
      const { reference, account } = await issueReference(harness, client);
      const save = (name: string, url: string) =>
        client.callTool({
          name: "update_mcp_server",
          arguments: { name, url, headers: { Authorization: reference } },
        });
      const failed = await save("linear", "file:///tmp/mcp");
      expect(failed.isError).toBe(true);
      expect(toolText(failed)).toMatch(/HTTP/);
      expect(await listManagedMcps()).toEqual([]);
      expect(await secretStore().read(account)).toBeUndefined();

      const pendingSaves = Promise.all([
        save("linear", "http://127.0.0.1/mcp"),
        save("other", "http://127.0.0.1/mcp"),
      ]);
      await until(() => !!harness.core.permissions[0]?.privateUse);
      harness.core.answer(harness.core.permissions[0]!.id, { allow: true, secretMode: "device" });
      const replies = await pendingSaves;
      const rejected = replies.filter((reply) => reply.isError);
      expect(rejected).toHaveLength(1);
      expect(toolText(rejected[0]!)).toMatch(/referência|reference/);
      const servers = await listManagedMcps();
      expect(servers).toHaveLength(1);
      expect((await resolveManagedMcp(servers[0]!)).config).toMatchObject({
        headers: { Authorization: SECRET },
      });
      expect(await secretStore().read(account)).toBeUndefined();
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "the principal cannot redeem a secret after 30 minutes and a declined card returns an error",
  async () => {
    using device = mockSystemSecrets();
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
  },
  TOOL_TIMEOUT_MS,
);

type Harness = Awaited<ReturnType<typeof startMcpFixture>>;

async function requestUse(harness: Harness, client: Client, operation: Record<string, unknown>) {
  const request = client.callTool({ name: "use_secret", arguments: { label: "Access", ...operation } });
  await until(() => !!harness.core.permissions[0]?.privateUse);
  const permission = harness.core.permissions[0]!;
  expect(harness.core.store.pendingPermissions(harness.core.conversation.id)).toEqual([]);
  expect(JSON.stringify(permission)).not.toContain(SECRET.trim());
  return { request, permission };
}

const localCommand = {
  command: {
    command: process.execPath,
    args: [
      "-e",
      "const input = await Bun.stdin.text(); console.error(input); console.log(input); process.exit(input.startsWith('  ') && input.endsWith('  ') ? 7 : 5)",
    ],
  },
};

test(
  "private stdin preserves whitespace and suppresses both streams, isolation and cancellation survive the bridge",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      const client = await harness.connect(core.main);
      const first = await requestUse(harness, client, localCommand);
      expect(first.permission.privateUse?.kind).toBe("command");
      core.answer(first.permission.id, { allow: true, secret: SECRET });
      expect(JSON.parse(toolText(await first.request))).toEqual({ exitCode: 7 });
      const second = await requestUse(harness, client, localCommand);
      expect(second.permission.privateUse?.hasSessionSecret).toBe(false);
      core.answer(second.permission.id, { allow: true, secretMode: "conversation", secret: SECRET });
      expect(JSON.parse(toolText(await second.request))).toEqual({ exitCode: 7 });
      const other = await requestUse(harness, client, { ...localCommand, label: "Different" });
      expect(other.permission.privateUse?.hasSessionSecret).toBe(false);
      core.answer(other.permission.id, { allow: true, secretMode: "reuseConversation" });
      expect((await other.request).isError).toBe(true);
      const reuse = await requestUse(harness, client, localCommand);
      expect(reuse.permission.privateUse?.hasSessionSecret).toBe(true);
      core.answer(reuse.permission.id, { allow: true, secretMode: "reuseConversation" });
      expect(JSON.parse(toolText(await reuse.request))).toEqual({ exitCode: 7 });
      const denied = await requestUse(harness, client, localCommand);
      core.answer(denied.permission.id, { allow: false, secret: SECRET });
      expect((await denied.request).isError).toBe(true);
      expect(device.write).not.toHaveBeenCalled();
      expect(JSON.stringify(core.messages())).not.toContain(SECRET.trim());
      expect(core.store.db.serialize().includes(SECRET.trim())).toBe(false);
      core.conversation.mode = "plan";
      const blocked = await client.callTool({
        name: "use_secret",
        arguments: { label: "Access", ...localCommand },
      });
      expect(blocked.isError).toBe(true);
      expect(core.permissions).toHaveLength(0);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "a saved credential has a name and a scope, is picked again by name and an older unnamed one is adopted",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      const client = await harness.connect(core.main);
      const save = { allow: true, secretMode: "device", secretName: "ACCESS", secretScope: "space" } as const;
      device.write.mockRejectedValueOnce(new Error(SECRET));
      const failed = await requestUse(harness, client, localCommand);
      expect(failed.permission.privateUse).toMatchObject({ suggestedName: "ACCESS", savedSecrets: [] });
      expect(failed.permission.privateUse?.scopes?.map(({ scope }) => scope)).toEqual(["project", "space", "global"]);
      core.answer(failed.permission.id, { ...save, secret: SECRET });
      const failure = await failed.request;
      expect(failure.isError).toBe(true);
      expect(toolText(failure)).not.toContain(SECRET.trim());
      expect(await Bun.file(secretsFile()).exists()).toBe(false);
      const unnamed = await requestUse(harness, client, localCommand);
      core.answer(unnamed.permission.id, { allow: true, secretMode: "device", secret: SECRET });
      expect((await unnamed.request).isError).toBe(true);
      const saved = await requestUse(harness, client, localCommand);
      core.answer(saved.permission.id, { ...save, secret: SECRET });
      expect(JSON.parse(toolText(await saved.request))).toEqual({ exitCode: 7 });
      expect([...device.credentials.keys()]).toEqual(["codebun.named-secrets/space/default/ACCESS"]);
      const [indexed] = await listNamedSecrets();
      expect(indexed).toMatchObject({ name: "ACCESS", scope: "space", scopeId: "default" });
      expect(indexed!.destinations).toHaveLength(1);
      expect(await readFile(namedSecretsFile(), "utf8")).not.toContain(SECRET.trim());
      const reused = await requestUse(harness, client, { ...localCommand, label: "Another label", name: "DEPLOY_KEY" });
      expect(reused.permission.privateUse).toMatchObject({
        suggestedName: "DEPLOY_KEY",
        savedSecrets: [{ name: "ACCESS", scope: "space" }],
      });
      core.answer(reused.permission.id, { allow: true, secretMode: "saved", secretName: "ACCESS", secretScope: "space" });
      expect(JSON.parse(toolText(await reused.request))).toEqual({ exitCode: 7 });
      const missing = await requestUse(harness, client, localCommand);
      core.answer(missing.permission.id, { allow: true, secretMode: "saved", secretName: "ACCESS", secretScope: "global" });
      expect((await missing.request).isError).toBe(true);

      const workspace = core.conversation.workspace;
      const legacyAccount = createHash("sha256")
        .update(JSON.stringify([workspace.id, workspace.activeRootId, "command", "Local · " + harness.repo, JSON.stringify([process.execPath, ...localCommand.command.args]) + " · stdin", "Old label"]))
        .digest("hex");
      device.credentials.set("codebun.private-operations/" + legacyAccount, SECRET);
      const adopted = await requestUse(harness, client, { ...localCommand, label: "Old label" });
      expect(adopted.permission.privateUse?.savedSecrets).toEqual([
        { name: "OLD_LABEL", scope: "project" },
        { name: "ACCESS", scope: "space" },
      ]);
      expect(device.credentials.has("codebun.private-operations/" + legacyAccount)).toBe(false);
      core.answer(adopted.permission.id, { allow: true, secretMode: "saved", secretName: "OLD_LABEL", secretScope: "project" });
      expect(JSON.parse(toolText(await adopted.request))).toEqual({ exitCode: 7 });

      await removeNamedSecret({ name: "ACCESS", scope: "space", scopeId: "default" });
      expect((await listNamedSecrets()).map(({ name }) => name)).toEqual(["OLD_LABEL"]);
      expect(device.credentials.size).toBe(1);
      expect(core.store.db.serialize().includes(SECRET.trim())).toBe(false);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "private SSH authorizations are checked again immediately before dispatch",
  async () => {
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      let directAllowed = true;
      let calls = 0;
      core.machines = {
        list: () => [{ id: "ssh-test", name: "fixture", enabled: true, kind: "ssh", directAllowed }],
        refresh: async () => {},
        limits: () => {
          throw new Error();
        },
        preparePrivateCommand: () => ({
          destination: "SSH fixture",
          operation: "/bin/example",
          async execute(secret) {
            calls++;
            return { exitCode: secret === SECRET ? 0 : 1, stdout: secret };
          },
        }),
      };
      const client = await harness.connect(core.main);
      const operation = { command: { command: "/bin/example", machine_id: "ssh-test" } };
      const first = await requestUse(harness, client, operation);
      directAllowed = false;
      core.answer(first.permission.id, { allow: true, secret: SECRET });
      expect((await first.request).isError).toBe(true);
      expect(calls).toBe(0);
      directAllowed = true;
      const second = await requestUse(harness, client, operation);
      core.answer(second.permission.id, { allow: true, secret: SECRET });
      expect(JSON.parse(toolText(await second.request))).toEqual({ exitCode: 0 });
      expect(calls).toBe(1);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "a temporary MCP authorization yields a single private relay with no cleartext in its launcher or reflected result",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    const { core } = harness;
    const relay = new Client({ name: "private-relay-fixture", version: "1" });
    const concurrent = new Client({ name: "second-relay-fixture", version: "1" });
    try {
      const client = await harness.connect(core.main);
      const request = client.callTool({
        name: "update_mcp_server",
        arguments: {
          name: "ephemeral",
          scope: "project",
          command: process.execPath,
          args: [resolve("tests/fixtures/private-server.ts")],
          env: { TEST_MARKER: "secret:ask" },
        },
      });
      await until(() => !!core.permissions[0]?.privateUse);
      const permission = core.permissions[0]!;
      expect(permission.privateUse?.hasReference).toBe(false);
      core.answer(permission.id, { allow: true, secret: SECRET });
      expect((await request).isError).not.toBe(true);
      const cwd = core.conversation.workspace.folders[0]!.path;
      const active = () =>
        activeManagedMcps(cwd, {
          projectPath: cwd,
          codebun: core.codebunInvocation,
          session: {
            actor: core.main,
            bridge: core.bridgeFor!(core.main),
          },
        });
      const launcher = (await active()).ephemeral!;
      expect(launcher?.command).toBeTruthy();
      expect(JSON.stringify(launcher)).not.toContain(SECRET.trim());
      const open = () =>
        new StdioClientTransport({
          command: launcher.command!,
          args: launcher.args,
          env: launcher.env,
          stderr: "pipe",
        });
      await relay.connect(open());
      const response = await relay.callTool({ name: "reflect", arguments: {} });
      expect(toolText(response)).toBe("[REDACTED]");
      await concurrent.connect(open());
      await expect(concurrent.listTools()).rejects.toThrow();
      await relay.close();
      expect((await active()).ephemeral).toBeUndefined();
      expect(await listManagedMcps()).toEqual([]);
      expect(device.credentials.size).toBe(0);
      expect(core.store.db.serialize().includes(SECRET.trim())).toBe(false);
    } finally {
      await concurrent.close();
      await relay.close();
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "a saved private MCP is bound to the approved project, launch directory, and executable",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      const client = await harness.connect(core.main);
      const registration = client.callTool({
        name: "update_mcp_server",
        arguments: {
          name: "bound",
          command: process.execPath,
          args: [resolve("tests/fixtures/private-server.ts")],
          env: { TEST_MARKER: "secret:ask" },
        },
      });
      await until(() => !!core.permissions[0]?.privateUse);
      const permission = core.permissions[0]!;
      expect(permission.privateUse?.operation).toContain("project");
      core.answer(permission.id, { allow: true, secret: SECRET, secretMode: "device" });
      expect((await registration).isError).not.toBe(true);
      const cwd = core.conversation.workspace.folders[0]!.path;
      const server = (await listManagedMcps())[0]!;
      expect(server.privateDirectory).toBe(cwd);
      expect(server.env).toEqual({ TEST_MARKER: "" });
      expect(device.credentials.size).toBe(1);
      const session = { actor: core.main, bridge: core.bridgeFor!(core.main) };
      const other = await activeManagedMcps(
        cwd,
        { projectPath: join(cwd, "elsewhere"), codebun: core.codebunInvocation, session },
      );
      expect(other.bound).toBeUndefined();
      const launched = await activeManagedMcps(cwd, { projectPath: cwd, codebun: core.codebunInvocation, session });
      expect(launched.bound?.args).toContain("private");
      expect(JSON.stringify(launched)).not.toContain(SECRET.trim());
      for (const modified of [
        { command: "other" },
        { privateDirectory: "/elsewhere" },
        { args: ["other"] },
        { scope: "global" as const },
      ]) {
        expect((await resolveManagedMcp({ ...server, ...modified }, cwd)).config).toBeUndefined();
      }
      const { testManagedMcp } = await import("../src/adapters/mcp/registry-inspection");
      expect(await testManagedMcp("bound", cwd)).toMatchObject({ ok: true, tools: [{ name: "reflect" }] });
      await client.callTool({ name: "update_mcp_server", arguments: { name: "bound", remove: true } });
      expect(device.credentials.size).toBe(0);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "a rejected API request sends nothing and ambiguous private actions never reach the card",
  async () => {
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      const client = await harness.connect(core.main);
      const https = { url: "https://example.invalid/api", method: "POST", body: '{"public":true}' };
      const pending = await requestUse(harness, client, { https });
      expect(pending.permission.privateUse).toMatchObject({ kind: "https", destination: https.url });
      expect(pending.permission.privateUse?.operation).toContain(https.body);
      core.answer(pending.permission.id, { allow: false });
      expect((await pending.request).isError).toBe(true);
      const ambiguous = await client.callTool({
        name: "use_secret",
        arguments: { label: "Key", https, ...localCommand },
      });
      expect(ambiguous.isError).toBe(true);
      expect(core.permissions).toHaveLength(0);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "a reference that expires while the private destination card is open cannot be registered",
  async () => {
    using device = mockSystemSecrets();
    const harness = await startMcpFixture();
    const { core } = harness;
    try {
      const client = await harness.connect(core.main);
      const { reference } = await issueReference(harness, client);
      const request = client.callTool({
        name: "update_mcp_server",
        arguments: {
          name: "expired",
          url: "https://example.invalid/api",
          headers: { Authorization: reference },
        },
      });
      await until(() => !!core.permissions[0]?.privateUse);
      const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 60_000);
      try {
        core.answer(core.permissions[0]!.id, { allow: true, secretMode: "device" });
        expect((await request).isError).toBe(true);
      } finally {
        clock.mockRestore();
      }
      expect(await listManagedMcps()).toEqual([]);
      expect(device.credentials.size).toBe(0);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "Autopiloto confirms the destination, returns only filled and never reaches the card for an unprotected page",
  async () => {
    const harness = await startMcpFixture();
    const { core } = harness;
    const autopilot = { origin: "https://example.invalid", selector: "#password" };
    const received: string[] = [];
    let releases = 0;
    let isReady = false;
    let cancellation = new AbortController();
    core.autopilot = {
      canUse: (actorId) => isReady && actorId === core.main.id,
      perform: async () => ({ released: true }),
      states: () => [],
      dispose() {},
      async prepareSecret(actorId, field, screenName) {
        expect({ actorId, field }).toEqual({ actorId: core.main.id, field: { ...field, submits: true } });
        return {
          screenId: `screen-${screenName}`,
          cancelled: cancellation.signal,
          async execute(secret) {
            received.push(secret);
            return { filled: true };
          },
          async dispose() {
            releases++;
          },
        };
      },
    };
    try {
      const client = await harness.connect(core.main);
      const attempt = (operation: Record<string, unknown>) =>
        client.callTool({ name: "use_secret", arguments: { label: "Access", ...operation } });
      expect((await attempt({ autopilot })).isError).toBe(true);
      isReady = true;
      for (const origin of ["http://example.invalid", "https://user@example.invalid", "https://example.invalid/login"])
        expect((await attempt({ autopilot: { ...autopilot, origin } })).isError).toBe(true);
      expect((await attempt({ autopilot, ...localCommand })).isError).toBe(true);
      expect(core.permissions).toHaveLength(0);
      const denied = await requestUse(harness, client, { autopilot: { ...autopilot, screenName: "Comprador" } });
      expect(denied.permission.privateUse).toMatchObject({
        kind: "autopilot", destination: autopilot.origin, operation: autopilot.selector, screenId: "screen-Comprador",
      });
      core.answer(denied.permission.id, { allow: false });
      expect((await denied.request).isError).toBe(true);
      expect({ received, releases }).toEqual({ received: [], releases: 1 });
      const local = await requestUse(harness, client, { autopilot: { ...autopilot, origin: "http://localhost:3000" } });
      core.answer(local.permission.id, { allow: true, secret: SECRET });
      expect(JSON.parse(toolText(await local.request))).toEqual({ filled: true });
      expect({ received, releases }).toEqual({ received: [SECRET], releases: 2 });
      expect(JSON.stringify(core.messages())).not.toContain(SECRET.trim());
      cancellation = new AbortController();
      cancellation.abort();
      const askPermission = spyOn(core, "requestPermission");
      expect((await attempt({ autopilot })).isError).toBe(true);
      expect(askPermission).not.toHaveBeenCalled();
      expect(releases).toBe(3);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);

test(
  "only an editing delegate can use its own browser and a refused field is released without a write",
  async () => {
    const harness = await startMcpFixture();
    const { core } = harness;
    const browser = { origin: "https://example.invalid", selector: "#password" };
    try {
      harness.adapters.claude.hold = true;
      const task = await core.spawn(core.main.id, {
        engine: "claude",
        editing: true,
        prompt: "Use the browser",
      });
      await until(() => !!harness.adapters.claude.sessions[0]?.wait);
      let releases = 0;
      let writes = 0;
      core.taskBrowsers = {
        isLive: () => true,
        perform: async () => ({ closed: true }),
        frame: async () => ({ state: "closed" }),
        control: async () => {},
        input: async () => {},
        releaseControls() {},
        dispose() {},
        async preparePrivateField(taskId, origin, selector) {
          expect(taskId).toBe(task.id);
          expect({ origin, selector }).toEqual(browser);
          return {
            async execute(secret) {
              expect(secret).toBe(SECRET);
              writes++;
              return { filled: true, unexpected: secret };
            },
            async dispose() {
              releases++;
            },
          };
        },
      };
      const principal = await harness.connect(core.main);
      expect(
        (await principal.callTool({ name: "use_secret", arguments: { label: "Access", browser } })).isError,
      ).toBe(true);
      const client = await harness.connect(core.actor(task.id));
      const denied = await requestUse(harness, client, { browser });
      core.answer(denied.permission.id, { allow: false });
      expect((await denied.request).isError).toBe(true);
      expect(writes).toBe(0);
      expect(releases).toBe(1);
      const pending = await requestUse(harness, client, { browser });
      core.answer(pending.permission.id, { allow: true, secret: SECRET });
      expect(JSON.parse(toolText(await pending.request))).toEqual({ filled: true });
      expect(writes).toBe(1);
      expect(releases).toBe(2);
    } finally {
      await harness.close();
    }
  },
  TOOL_TIMEOUT_MS,
);
