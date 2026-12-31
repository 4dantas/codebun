import { expect, test } from "bun:test";
import { join } from "node:path";
import { chmod, rm, stat, writeFile } from "node:fs/promises";
import { readAgentAccounts, saveAgentAccount } from "../src/application/agent-accounts";
import { spacesKey } from "../src/application/project-spaces";
import { removeAgentAccount } from "../src/application/agent-account-removal";
import { availabilityKey } from "../src/application/availability";
import { accountEnvironment, accountDirectory } from "../src/adapters/engines/account-environment";
import { agentManifest, resolveEngineHome } from "../src/adapters/engines/manifest";
import { ClaudeAdapter } from "../src/adapters/engines/claude";
import { CodexAdapter } from "../src/adapters/engines/codex";
import { nativeAuthStatus } from "../src/adapters/auth/native";
import { modelsKey } from "../src/application/models";
import { selectRoute } from "../src/domain/models/select";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createCoordinator } from "../src/composition/local-coordinator";
import { isAccountEngine, isEngine, type AccountEngineId, type Task } from "../src/domain/types";
import { FakeAdapter, fakeAdapters, fixture, until } from "./helpers";

test("account tag format agrees with the window on the shared cases", async () => {
  const cases: { accepted: string[]; refused: string[] } = await Bun.file(join(import.meta.dir, "fixtures/account-tags.json")).json();
  const empty = { preference: () => null, setPreference: () => {} } as unknown as Store;
  const create = (tag: string) => saveAgentAccount(empty, "project", { engine: "claude", tag, create: true });
  for (const tag of cases.accepted) expect(() => create(tag), tag).not.toThrow();
  for (const tag of cases.refused) expect(() => create(tag), tag).toThrow();
});

test("account tags are unique per provider and renaming preserves native sessions in an older store", async () => {
  const sandbox = await fixture();
  const path = join(sandbox.directory, "db");
  const original = new Store(path);
  original.saveNative("chat", "actor", { engine: "claude", nativeId: "original", cwd: sandbox.repo });
  original.close();
  const store = new Store(path);
  try {
    const create = (tag: string) => saveAgentAccount(store, "project", { engine: "claude", tag, create: true });
    expect(readAgentAccounts(store)).toEqual([]);
    for (const invalid of [" ", "a/b", "a\nb", "x".repeat(25)]) expect(() => create(invalid)).toThrow();
    const account = create(" Trabalho ");
    expect(isAccountEngine(account)).toBe(true);
    expect(isEngine("claude@../../secrets")).toBe(false);
    expect(() => create("trabalho")).toThrow();
    create("São Paulo");
    expect(() => create(" Sa\u0303o Paulo ")).toThrow();
    expect(() => saveAgentAccount(store, "project", { engine: account, tag: "" })).toThrow();
    saveAgentAccount(store, "project", { engine: "codex", tag: "Trabalho", create: true });
    store.saveNative("chat", "actor", { engine: account, nativeId: "separate", cwd: sandbox.repo });
    saveAgentAccount(store, "project", { engine: account, tag: "Empresa" });
    expect(store.native("chat", "actor", "claude")?.id).toBe("original");
    expect(store.native("chat", "actor", account)?.id).toBe("separate");
    expect(readAgentAccounts(store).find(saved => saved.id === account)?.tag).toBe("Empresa");
    expect(agentManifest(account).binary).toBe("claude");
    expect(() => saveAgentAccount(store, "project", { engine: "cursor", tag: "Outra", create: true })).toThrow();
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("a logged-in account can be hidden from one space, including explicit delegation, without touching another", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "db"));
  const workspace = await loadWorkspace(sandbox.repo);
  const account = saveAgentAccount(store, workspace.id, { engine: "claude", tag: "Trabalho", create: true });
  const agent = new FakeAdapter(account);
  const core = createCoordinator(store, workspace, { ...fakeAdapters(), [account]: agent });
  const setSpace = (id: string) => store.setPreference(spacesKey, JSON.stringify({
    spaces: ["default", "work"].map(space => ({ id: space, name: space, icon: "Layers", color: "accent" })),
    membership: { [workspace.id]: id },
  }));
  try {
    expect(core.orchestration()).toContain('account "Trabalho"');
    setSpace("work");
    expect(core.availableEngines()).not.toContain(account);
    core.setAvailability("space", { agents: [account, "codex"] });
    core.setAvailability("workspace", { agents: ["claude", account] });
    core.setAvailability("session", { agents: ["claude", "codex", account] });
    expect(core.availableEngines()).toEqual([account]);
    store.setPreference(modelsKey(account), JSON.stringify([{ id: "claude-opus-5-5", name: "Opus", efforts: [] }]));
    const routes = core.routeCandidates("claude");
    expect(routes.map(route => route.engine)).toEqual([account]);
    expect(selectRoute({ task: "implement" }, routes)?.engine).toBe(account);
    await expect(core.switch("claude")).rejects.toThrow();
    await expect(core.spawn(core.main.id, { engine: "claude", prompt: "blocked" })).rejects.toThrow();
    const task = await core.spawn(core.main.id, { engine: account, prompt: "allowed" });
    await until(() => agent.sessions.length === 1);
    expect(task.engine).toBe(account);
    core.setAvailability("workspace");
    core.setAvailability("session");
    setSpace("default");
    expect(core.availableEngines()).toContain("claude");
    expect(core.availableEngines()).toContain(account);
    setSpace("work");
    expect(core.availableEngines()).not.toContain("claude");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("account status and concurrent probes run with separate CLI homes and no inherited login", async () => {
  const sandbox = await fixture();
  const previous = process.env.CODEBUN_STATE_DIR;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEBUN_STATE_DIR = sandbox.directory;
  process.env.CODEX_HOME = sandbox.directory;
  const store = new Store(join(sandbox.directory, "db"));
  try {
    const claude = saveAgentAccount(store, "project", { engine: "claude", tag: "Company", create: true });
    const codex = saveAgentAccount(store, "project", { engine: "codex", tag: "Company", create: true });
    if (!isAccountEngine(claude) || !isAccountEngine(codex)) throw new Error("Missing accounts");
    const inherited = { PATH: "/path", CLAUDE_CODE_OAUTH_TOKEN: "secret", OPENAI_API_KEY: "secret", CODEX_HOME: "/personal" };
    expect(accountEnvironment("claude", inherited)).toBeUndefined();
    expect(accountEnvironment(claude, inherited)).toEqual({ PATH: "/path", CLAUDE_CONFIG_DIR: accountDirectory(claude) });
    expect(accountEnvironment(codex, inherited)).toEqual({ PATH: "/path", CODEX_HOME: accountDirectory(codex) });
    expect(inherited.CODEX_HOME).toBe("/personal");
    expect((await stat(accountDirectory(claude))).mode & 0o777).toBe(0o700);
    const codexClaims = Buffer.from(JSON.stringify({
      email: "codex-work@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "team" },
    })).toString("base64url");
    await writeFile(join(accountDirectory(codex), "auth.json"), JSON.stringify({
      tokens: { id_token: `header.${codexClaims}.unsigned-fixture` },
    }));
    const executable = join(sandbox.directory, "agent");
    await writeFile(executable, `#!${process.execPath}
if (process.argv.includes("--version")) process.exit(0)
if (process.argv.includes("auth")) console.log(JSON.stringify({
  loggedIn: process.env.CLAUDE_CONFIG_DIR === ${JSON.stringify(resolveEngineHome(claude))},
  email: "claude-work@example.com", authMethod: "claude.ai", subscriptionType: "team",
}))
else if (process.env.CODEX_HOME !== ${JSON.stringify(resolveEngineHome(codex))}) process.exit(1)
`);
    await chmod(executable, 0o700);
    const probes = await Promise.all([new ClaudeAdapter(executable, claude).probe(), new CodexAdapter(executable, codex).probe()]);
    expect(probes).toMatchObject([
      { engine: claude, authenticated: true, identity: "claude-work@example.com", plan: "Team" },
      { engine: codex, authenticated: true, identity: "codex-work@example.com", plan: "Team" },
    ]);
    await rm(accountDirectory(claude), { recursive: true });
    expect((await nativeAuthStatus(claude, executable)).authenticated).toBe(false);
    expect(await stat(accountDirectory(claude)).catch(() => undefined)).toBeUndefined();
    const originalClaude = await nativeAuthStatus("claude", executable);
    expect(originalClaude.authenticated).toBe(false);
    expect(originalClaude.identity).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.CODEBUN_STATE_DIR;
    else process.env.CODEBUN_STATE_DIR = previous;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    store.close();
    await sandbox.cleanup();
  }
});


for (const provider of ["codex", "claude"] as const) {
  test(`${provider} uses the account home for models, capacity and native sessions`, async () => {
    const sandbox = await fixture();
    const previous = process.env.CODEBUN_STATE_DIR;
    process.env.CODEBUN_STATE_DIR = sandbox.directory;
    const executable = join(sandbox.directory, provider);
    const account = `${provider}@${"c".repeat(32)}` as const;
    const variable = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
    const fixturePath = join(import.meta.dir, "fixtures", "settings-native.ts");
    const log = join(sandbox.directory, "native.jsonl");
    const adapter = provider === "claude" ? new ClaudeAdapter(executable, account) : new CodexAdapter(executable, account);
    let session;
    try {
      await writeFile(executable, `#!/bin/sh
test "$${variable}" = "${accountDirectory(account)}" || exit 2
exec "${process.execPath}" "${fixturePath}" "${provider}" "${log}" normal "$@"
`, { mode: 0o700 });
      expect((await adapter.listModels(sandbox.repo)).length).toBeGreaterThan(0);
      expect(await adapter.readUsage(sandbox.repo)).toMatchObject({ engine: account, status: "available" });
      session = await adapter.open({
        actorId: "principal", cwd: sandbox.repo, originCwd: sandbox.repo,
        roots: [sandbox.repo], mode: "auto", instructions: "Offline test",
      }, { emit() {}, async ask() { return { allow: false }; } });
      expect(session.engine).toBe(account);
      expect((await session.readUsage?.())?.engine).toBe(account);
    } finally {
      await session?.close();
      if (previous === undefined) delete process.env.CODEBUN_STATE_DIR;
      else process.env.CODEBUN_STATE_DIR = previous;
      await sandbox.cleanup();
    }
  }, 15000);
}

test("removing an account forgets its choices and hands its sessions to the original account", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "db"));
  const workspace = await loadWorkspace(sandbox.repo);
  const account = saveAgentAccount(store, workspace.id, { engine: "claude", tag: "Trabalho", create: true }) as AccountEngineId;
  const kept = saveAgentAccount(store, workspace.id, { engine: "claude", tag: "Outra", create: true }) as AccountEngineId;
  const adapters = { ...fakeAdapters(), [account]: new FakeAdapter(account), [kept]: new FakeAdapter(kept) };
  store.setPreference("engine", "claude");
  const core = createCoordinator(store, workspace, adapters);
  try {
    core.setAvailability("space", { agents: [account, "codex"] });
    core.setAvailability("workspace", { agents: [account] });
    core.setAvailability("session", { agents: [account, "codex"] });
    await until(() => core.conversation.engine === account && !core.switching);
    store.saveConversation({ ...core.conversation, id: "parked", availability: undefined });
    store.setPreference("engine", account);
    store.setPreference("delegation", account);
    store.setPreference(`engine-connected:${account}`, "1");
    store.setPreference(modelsKey(account), "[]");
    const waiting: Task = {
      id: "waiting", conversationId: "parked", parentId: "principal:0", engine: account, rootId: workspace.activeRootId,
      prompt: "", depth: 1, state: "queued", editing: false, generation: 0, awaitingAuthentication: true,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    store.saveTask(waiting);
    store.saveTask({ ...waiting, id: "other-account", engine: kept });

    await core.leaveRemovedAccount(account);
    removeAgentAccount(store, account);

    expect(readAgentAccounts(store).map(saved => saved.id)).toEqual([kept]);
    expect(core.conversation.engine).toBe("claude");
    expect(core.main.engine).toBe("claude");
    expect(store.conversation(core.conversation.id)).toMatchObject({ engine: "claude", availability: { agents: ["claude"] } });
    expect(store.conversation("parked")?.engine).toBe("claude");
    const states = Object.fromEntries(store.tasks("parked").map(task => [task.id, [task.state, task.awaitingAuthentication]]));
    expect(states).toEqual({ waiting: ["cancelled", false], "other-account": ["queued", true] });
    expect(store.preference("engine")).toBe("claude");
    expect(store.preference("delegation")).toBe("claude");
    expect(store.preference(`engine-connected:${account}`)).toBeUndefined();
    expect(store.preference(modelsKey(account))).toBeUndefined();
    expect(store.preference(availabilityKey(workspace.id))).toBe(JSON.stringify({ agents: ["claude"] }));
    for (const key of store.preferenceKeys("space-agents:")) expect(store.preference(key)).not.toContain(account);
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
