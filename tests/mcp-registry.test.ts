import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discoverAgentMcps } from "../src/adapters/mcp/agent-mcp-discovery";
import {
  activeManagedMcps,
  activeManagedSkills,
  listManagedMcps,
  readManagedSkill,
  removeManagedMcp,
  toggleManagedMcp,
  toggleManagedSkill,
  upsertManagedMcp,
} from "../src/adapters/mcp/registry";
import { describeMcpRegistry, testManagedMcp } from "../src/adapters/mcp/registry-inspection";
import { mcpSecretAccount, secretStore } from "../src/adapters/mcp/secret-store";
import type { McpWarning } from "../src/domain/mcp-registry";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createCoordinator } from "../src/composition/local-coordinator";
import { fakeAdapters, writeSkill } from "./helpers";

const previousRegistryDirectory = process.env.CODEBUN_REGISTRY_DIR;
const previousSecretStore = process.env.CODEBUN_SECRET_STORE;
const previousHome = process.env.HOME;
const missingEnvironment = "CODEBUN_TEST_MCP_MISSING_VARIABLE";
const previousMissingEnvironment = process.env[missingEnvironment];
const availableEnvironment = "CODEBUN_TEST_MCP_AVAILABLE_VARIABLE";
const previousAvailableEnvironment = process.env[availableEnvironment];
const privatePermissions = 0o600;
const permissionBits = 0o777;
let home: string;
let registryDirectory: string;

function restoreEnvironment(name: string, previous: string | undefined) {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "codebun-mcp-registry-"));
  registryDirectory = join(home, "registry");
  await mkdir(registryDirectory);
  process.env.HOME = home;
  process.env.CODEBUN_REGISTRY_DIR = registryDirectory;
  process.env.CODEBUN_SECRET_STORE = "file";
  delete process.env[missingEnvironment];
  process.env[availableEnvironment] = "available";
});

afterEach(async () => {
  restoreEnvironment("HOME", previousHome);
  restoreEnvironment("CODEBUN_REGISTRY_DIR", previousRegistryDirectory);
  restoreEnvironment("CODEBUN_SECRET_STORE", previousSecretStore);
  restoreEnvironment(missingEnvironment, previousMissingEnvironment);
  restoreEnvironment(availableEnvironment, previousAvailableEnvironment);
  await rm(home, { recursive: true, force: true });
});

const stdioServer = { enabled: true, scope: "global", transport: "stdio", command: "fake-mcp" } as const;

test("opening a legacy registry moves literals to the secret store and removal clears the accounts", async () => {
  const filename = join(registryDirectory, "mcps.json");
  const legacy = {
    ...stdioServer,
    name: "legacy",
    installedAt: "2026-01-01T00:00:00.000Z",
    env: { LITERAL: "old-credential", REFERENCE: "${env:CODEBUN_TEST_MCP_AVAILABLE_VARIABLE}" },
  };
  await writeFile(filename, JSON.stringify([legacy]));
  await chmod(filename, 0o644);

  const [migrated] = await listManagedMcps();
  expect(migrated).toMatchObject({
    installedAt: legacy.installedAt,
    env: { LITERAL: "", REFERENCE: legacy.env.REFERENCE },
    secrets: { env: ["LITERAL"] },
  });
  expect(await readFile(filename, "utf8")).not.toContain("old-credential");
  expect((await stat(filename)).mode & permissionBits).toBe(privatePermissions);
  expect((await stat(join(registryDirectory, "secrets.json"))).mode & permissionBits).toBe(privatePermissions);
  expect((await activeManagedMcps(home)).legacy?.env).toEqual({ LITERAL: "old-credential", REFERENCE: "available" });

  await upsertManagedMcp({ ...legacy, env: { ...legacy.env, LITERAL: "" } });
  const account = mcpSecretAccount("legacy", "env", "LITERAL");
  expect(await secretStore().read(account)).toBe("old-credential");
  await secretStore().write(mcpSecretAccount("legacy", "oauth", "accessToken"), "old-token");
  await removeManagedMcp("legacy");
  expect(await secretStore().read(account)).toBeUndefined();
  expect(await secretStore().read(mcpSecretAccount("legacy", "oauth", "accessToken"))).toBeUndefined();
});

test("missing managed variables omit just that server and appear in list and test warnings", async () => {
  await upsertManagedMcp({
    ...stdioServer, name: "omitted",
    args: ["${CODEBUN_TEST_MCP_MISSING_VARIABLE}"],
    env: { TOKEN: "${env:CODEBUN_TEST_MCP_MISSING_VARIABLE}" },
  });
  await upsertManagedMcp({
    ...stdioServer, name: "ready",
    command: "${CODEBUN_TEST_MCP_AVAILABLE_VARIABLE}",
    args: ["${workspaceFolder}", "${CODEBUN_TEST_MCP_MISSING_VARIABLE:-fallback}"],
    env: { TOKEN: "${CODEBUN_TEST_MCP_AVAILABLE_VARIABLE}" },
  });

  const warnings: McpWarning[] = [];
  const configs = await activeManagedMcps(home, (warning) => warnings.push(warning));
  expect(configs).toEqual({
    ready: { type: "stdio", command: "available", args: [home, "fallback"], env: { TOKEN: "available" } },
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({ server: "omitted", message: expect.stringContaining(missingEnvironment) });
  expect((await describeMcpRegistry(home)).warnings).toEqual(warnings);
  expect(await testManagedMcp("omitted", home)).toMatchObject({
    ok: false, tools: [], missingVariables: [missingEnvironment],
  });
});

test("opening a session publishes managed and workspace MCP warnings as system messages", async () => {
  const adapters = fakeAdapters();
  const store = new Store(join(home, "state", "db"));
  const workspace = await loadWorkspace(home);
  const coordinator = createCoordinator(store, workspace, adapters, undefined, undefined, undefined, undefined, []);
  const mcpSource = join(home, "mcp.json");
  await writeFile(mcpSource, JSON.stringify({ mcpServers: {
    workspaceMissing: { command: "${CODEBUN_TEST_MCP_MISSING_VARIABLE}" },
    workspaceReady: { command: "workspace-mcp" },
  } }));
  await upsertManagedMcp({
    ...stdioServer, name: "managedMissing",
    args: ["${CODEBUN_TEST_MCP_MISSING_VARIABLE}"],
  });
  try {
    await coordinator.importMcp(mcpSource);
    const opened = adapters[coordinator.main.engine as keyof typeof adapters].sessions.at(-1);
    expect(opened?.options.mcp).toEqual({
      workspaceReady: { type: "stdio", command: "workspace-mcp", args: [], env: {} },
    });
    const messages = store.messages(coordinator.conversation.id, 50)
      .filter((message) => message.role === "system" && message.text.includes(missingEnvironment));
    expect(messages.map((message) => message.text)).toEqual([
      expect.stringContaining("managedMissing"), expect.stringContaining("workspaceMissing"),
    ]);
  } finally {
    await coordinator.shutdown();
  }
});

test("project overrides use the project root while references use the worktree", async () => {
  const projectPath = join(home, "project");
  const worktree = join(home, "worktree");
  const otherPath = join(home, "other");
  await upsertManagedMcp({ ...stdioServer, name: "global", args: ["${workspaceFolder}"] });
  await upsertManagedMcp({ ...stdioServer, name: "local", scope: "project", projectPath });
  await writeSkill("review", "Review the change.\n");
  await toggleManagedMcp("global", false, `${projectPath}/nested/..`);
  await toggleManagedSkill("review", false, `${projectPath}/nested/..`);
  expect(Object.keys(await activeManagedMcps(worktree, undefined, projectPath))).toEqual(["local"]);
  expect((await activeManagedMcps(otherPath)).global?.args).toEqual([otherPath]);
  expect(await activeManagedSkills(projectPath)).toEqual([]);
  await expect(readManagedSkill("review", projectPath)).rejects.toThrow();
  expect(await activeManagedSkills(otherPath)).toHaveLength(1);
  expect((await stat(join(registryDirectory, "skills.json"))).mode & permissionBits).toBe(privatePermissions);

  await toggleManagedMcp("global", true, projectPath);
  await toggleManagedSkill("review", true, projectPath);
  expect((await activeManagedMcps(worktree, undefined, projectPath)).global?.args).toEqual([worktree]);
  expect(await activeManagedSkills(projectPath)).toHaveLength(1);
});

async function writeConfig(base: string, relativePath: string, content: string) {
  const file = join(base, relativePath);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

test("discovery merges matching config entries, redacts literals and marks SSE", async () => {
  const project = join(home, "project");
  const shared = { command: "fake-mcp", env: { TOKEN: "local-secret", REGION: "${REGION}" } };
  const claudeConfig = JSON.stringify({ mcpServers: { shared } });
  const source = await writeConfig(home, ".claude.json", claudeConfig);
  await writeConfig(project, ".mcp.json", JSON.stringify({ mcpServers: { project: { command: "project-tool" } } }));
  await writeConfig(home, ".cursor/mcp.json", '{ "mcpServers": {} }');
  await writeConfig(project, ".cursor/mcp.json", JSON.stringify({ mcpServers: { shared, stream: { type: "sse", url: "http://localhost/sse" } } }));
  await writeConfig(home, ".codex/config.toml", '[mcp_servers.remote]\nurl = "http://localhost/mcp"\nbearer_token_env_var = "TOKEN"\n[mcp_servers.remote.http_headers]\nExtra = "other-secret"\n');
  await writeConfig(home, ".gemini/antigravity/mcp_config.json", JSON.stringify({ mcpServers: { gravity: { serverUrl: "http://localhost/mcp" } } }));
  await upsertManagedMcp({ ...stdioServer, name: "shared" });

  const found = await discoverAgentMcps({ home, projectPaths: [project] });
  expect(found.map(({ name }) => name)).toEqual(["gravity", "project", "remote", "shared", "stream"]);
  expect(found.find(({ name }) => name === "shared")).toMatchObject({
    agents: ["Claude Code", "Cursor"],
    env: { TOKEN: "", REGION: "${REGION}" },
    blankedKeys: ["TOKEN"],
    alreadyAdded: true,
  });
  expect(found.find(({ name }) => name === "remote")).toMatchObject({
    agents: ["Codex"],
    headers: { Authorization: "Bearer ${TOKEN}", Extra: "" },
    blankedKeys: ["Extra"],
    alreadyAdded: false,
  });
  expect(found.find(({ name }) => name === "stream")?.unsupported).toBe("sse");
  expect(await readFile(source, "utf8")).toBe(claudeConfig);
});

test("registry test lists tools over stdio in the selected project", async () => {
  const fakeMcp = await writeConfig(home, "fake-mcp.js", `
    import { createInterface } from "node:readline";
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const responses = {
        initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
        "tools/list": { tools: [{ name: process.env.MCP_FIXTURE_TOOL, description: process.cwd(), inputSchema: { type: "object" } }] }
      };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result: responses[method] }));
    }
  `);
  await upsertManagedMcp({
    ...stdioServer, name: "fixture", command: process.execPath,
    args: [fakeMcp], env: { MCP_FIXTURE_TOOL: "lookup" },
  });
  expect(await testManagedMcp("fixture", home)).toEqual({ ok: true, tools: [{ name: "lookup", description: home }] });
});

test("OAuth registry status reads the access token from the configured secret store", async () => {
  await upsertManagedMcp({
    name: "login", scope: "global", enabled: true, transport: "http",
    url: "http://localhost/mcp", oauth: {},
  });
  expect((await describeMcpRegistry(home)).servers[0]?.signIn).toBe("needs-sign-in");
  expect(await testManagedMcp("login", home)).toMatchObject({ ok: false, needsSignIn: true, tools: [] });
  expect((await describeMcpRegistry(home)).servers[0]?.secretsInFile).toEqual([]);
  await secretStore().write(mcpSecretAccount("login", "oauth", "accessToken"), "fixture-token");
  expect((await describeMcpRegistry(home)).servers[0]?.secretsInFile).toEqual(["oauth/accessToken"]);
  expect((await describeMcpRegistry(home)).servers[0]?.signIn).toBe("signed-in");
});

test("saving HTTP OAuth keeps the client secret in the keychain and removes all OAuth accounts", async () => {
  const server = {
    name: "authenticated", scope: "global", enabled: true, transport: "http", url: "http://localhost/mcp",
  } as const;
  const oauth = { clientId: "example-client", scopes: ["read"] };
  const clientSecret = "fixture-client-secret";
  const saved = await upsertManagedMcp({ ...server, oauth: { ...oauth, clientSecret } });

  const expectedOAuth = { ...oauth, hasClientSecret: true };
  expect(saved.oauth).toEqual(expectedOAuth);
  expect(await readFile(join(registryDirectory, "mcps.json"), "utf8")).not.toContain(clientSecret);

  const store = secretStore();
  const clientSecretAccount = mcpSecretAccount(server.name, "oauth", "clientSecret");
  for (const update of [oauth, { ...oauth, clientSecret: "" }]) {
    expect((await upsertManagedMcp({ ...server, oauth: update })).oauth).toEqual(expectedOAuth);
    expect(await store.read(clientSecretAccount)).toBe(clientSecret);
  }

  const cleared = await upsertManagedMcp({ ...server, oauth: { ...oauth, clientSecret: null } });
  expect(cleared.oauth).toEqual({ ...oauth, hasClientSecret: false });
  expect((await listManagedMcps())[0]?.oauth?.hasClientSecret).toBe(false);
  expect(await store.read(clientSecretAccount)).toBeUndefined();
  await upsertManagedMcp({ ...server, oauth: { ...oauth, clientSecret } });

  const registrationAccounts = ["clientId", "refreshToken", "expiresAt", "accessToken"].map(
    (key) => mcpSecretAccount(server.name, "oauth", key),
  );
  for (const account of registrationAccounts) await store.write(account, "fixture");
  await removeManagedMcp(server.name);
  for (const account of [...registrationAccounts, clientSecretAccount]) {
    expect(await store.read(account)).toBeUndefined();
  }
});

test("saving env and headers removes omitted keys and clears all secrets for empty maps", async () => {
  const servers = [
    { field: "env", server: { ...stdioServer, name: "stdio" } },
    { field: "headers", server: {
      name: "http", scope: "global", enabled: true, transport: "http", url: "http://localhost/mcp",
    } },
  ] as const;
  const store = secretStore();
  for (const { field, server } of servers) {
    await upsertManagedMcp({ ...server, [field]: { KEPT: "keep-secret", REMOVED: "remove-secret" } });
    const keptAccount = mcpSecretAccount(server.name, field, "KEPT");
    const removedAccount = mcpSecretAccount(server.name, field, "REMOVED");
    const saved = await upsertManagedMcp({ ...server, [field]: { KEPT: "" } });
    expect(saved[field]).toEqual({ KEPT: "" });
    expect(saved.secrets?.[field]).toEqual(["KEPT"]);
    expect(await store.read(keptAccount)).toBe("keep-secret");
    expect(await store.read(removedAccount)).toBeUndefined();

    const cleared = await upsertManagedMcp({ ...server, [field]: {} });
    expect(Object.keys(cleared[field] ?? {})).toEqual([]);
    expect(cleared.secrets).toBeUndefined();
    expect(await store.read(keptAccount)).toBeUndefined();
  }
});

test("OpenCode MCP discovery reads command arrays and masks environment values", async () => {
  const servers = {
    docs: { type: "local", command: ["node", "docs.js"], environment: { TOKEN: "private-value" } },
    remote: { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "private-header" } },
  };
  await writeFile(join(home, "opencode.jsonc"), JSON.stringify({ mcp: { servers } }));
  const entries = await discoverAgentMcps({ home, projectPaths: [home] });
  expect(entries.find(server => server.name === "docs")).toMatchObject({
    command: "node", args: ["docs.js"], agents: ["OpenCode"], env: { TOKEN: "" }, blankedKeys: ["TOKEN"],
  });
  expect(entries.find(server => server.name === "remote")).toMatchObject({
    transport: "http", agents: ["OpenCode"], headers: { Authorization: "" },
  });
  expect(JSON.stringify(entries)).not.toContain("private-");
});

test("changing the URL ends the sign-in but keeps a client secret the person typed or kept", async () => {
  const server = { name: "moved", scope: "global", enabled: true, transport: "http" } as const;
  const store = secretStore();
  const account = (key: string) => mcpSecretAccount(server.name, "oauth", key);
  const save = (url: string, clientSecret?: string) =>
    upsertManagedMcp({ ...server, url, oauth: { clientSecret } });

  await save("http://localhost/one", "typed-secret");
  await store.write(account("accessToken"), "fixture");
  expect((await save("http://localhost/two")).oauth?.hasClientSecret).toBe(true);
  expect(await store.read(account("clientSecret"))).toBe("typed-secret");
  expect(await store.read(account("accessToken"))).toBeUndefined();

  expect((await save("http://localhost/three", "new-secret")).oauth?.hasClientSecret).toBe(true);
  expect(await store.read(account("clientSecret"))).toBe("new-secret");

  await store.remove(account("clientSecret"));
  expect((await save("http://localhost/three")).oauth?.hasClientSecret).toBe(false);

  await store.write(account("clientId"), "registered");
  await store.write(account("clientSecret"), "registered-secret");
  expect((await save("http://localhost/four")).oauth?.hasClientSecret).toBe(false);
  expect(await store.read(account("clientSecret"))).toBeUndefined();

  await save("http://localhost/four", "marked-as-typed");
  await store.write(account("clientId"), "registered");
  await store.write(account("clientSecret"), "registered-secret");
  expect((await save("http://localhost/five")).oauth?.hasClientSecret).toBe(false);
  expect(await store.read(account("clientSecret"))).toBeUndefined();
});
