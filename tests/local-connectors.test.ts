import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loginCommand, nativeAuthStatus, runNativeLogin } from "../src/adapters/auth/native";
import { nativeAdapters } from "../src/adapters/engines";
import { KimiCodeAdapter } from "../src/adapters/engines/kimi-code";
import { QwenCodeAdapter } from "../src/adapters/engines/qwen-code";
import { acpSessionRequest } from "../src/adapters/engines/acp-setup";
import { connectionManifest, rememberRegistryManifests } from "../src/adapters/engines/manifest";
import { RegistryAgents } from "../src/adapters/engines/registry/registry-agents";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { AgentConnections } from "../src/application/agent-connections";
import { runLocalCommand } from "../src/composition/local-commands";
import { createCoordinator } from "../src/composition/local-coordinator";
import type { EventSink, SessionOptions } from "../src/domain/types";
import type { Modal } from "../src/presentation/commands/commands";
import { FakeAdapter, fakeAdapters, fixture } from "./helpers";

afterEach(() => rememberRegistryManifests([]));

const packages = [
  { id: "qwen-code", command: "qwen", name: "@qwen-code/qwen-code", bin: "cli-entry.js", args: ["--acp"], login: [] },
  { id: "kimi-code", command: "kimi", name: "@moonshot-ai/kimi-code", bin: "dist/main.mjs", args: ["acp"], login: ["login"] },
];

async function linkPackage(directory: string, agent: (typeof packages)[number]) {
  const folder = join(directory, agent.name);
  const entry = join(folder, agent.bin);
  const log = join(directory, agent.command + ".jsonl");
  const script = resolve(import.meta.dir, "fixtures/registry-acp.ts");
  await mkdir(join(folder, "dist"), { recursive: true });
  await writeFile(join(folder, "package.json"), JSON.stringify({
    name: agent.name, version: "1.2.3", bin: { [agent.command]: agent.bin },
  }));
  await writeFile(entry, `#!/bin/sh\nexec "${process.execPath}" "${script}" "${log}" "$@"\n`, { mode: 0o755 });
  await symlink(entry, join(directory, agent.command));
}

function serveCatalogue(response: () => Response): typeof fetch {
  return Object.assign(async () => response(), { preconnect: fetch.preconnect });
}

const offline = serveCatalogue(() => new Response("", { status: 503 }));
const sink: EventSink = { emit() {}, async ask() { return { allow: false }; } };

for (const agent of packages) {
  test(`${agent.id} links the installed CLI offline, opens ACP and removes only the connector`, async () => {
    const sandbox = await fixture();
    try {
      await linkPackage(sandbox.directory, agent);
      const options = { directory: join(sandbox.directory, "agents"), searchPath: sandbox.directory, fetch: offline };
      const registry = new RegistryAgents(options);
      const command = join(sandbox.directory, agent.command);
      expect((await registry.list(agent.id)).agents).toHaveLength(1);
      const installed = await registry.install(agent.id);
      expect(installed).toMatchObject({ command, args: agent.args, version: "1.2.3", engine: "acp:" + agent.id });
      const reloaded = new RegistryAgents(options);
      const adapter = reloaded.adapters()[0]!;
      expect(loginCommand(adapter.id)).toEqual({ command, args: agent.login });
      const probe = await adapter.probe();
      expect(probe).toMatchObject({ available: true, executable: command });
      expect((await nativeAuthStatus(adapter.id, command)).auth).toEqual(probe.auth);
      const session = await adapter.open({
        actorId: "principal", cwd: sandbox.repo, originCwd: sandbox.repo, roots: [sandbox.repo], mode: "auto",
        instructions: "Test", bridge: { command: "cb", args: ["mcp-bridge"], env: {} },
      }, sink);
      try {
        expect(await session.turn("ping")).toEqual({ status: "completed", text: "hello: ping" });
        expect(await session.inspect?.("mcp")).toMatchObject([{ name: "codebun" }]);
        expect(await session.readUsage?.()).toMatchObject({
          status: "available", windows: [], session: { contextTokens: 35, contextWindow: 1000 },
        });
      } finally {
        await session.close();
      }
      const logged = await readFile(join(sandbox.directory, agent.command + ".jsonl"), "utf8");
      expect(JSON.parse(logged).args).toEqual(agent.args);
      await reloaded.remove(agent.id);
      expect(reloaded.installed()).toEqual([]);
      expect(existsSync(command)).toBe(true);
    } finally {
      await sandbox.cleanup();
    }
  });
}

test.each(packages)("$id preserves the native adapter, verifies login and cleans up model discovery", async (agent) => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  try {
    await linkPackage(sandbox.directory, agent);
    const registry = new RegistryAgents({ directory: join(sandbox.directory, "agents"), searchPath: sandbox.directory, fetch: offline });
    const { engine, command } = await registry.install(agent.id);
    store.setPreference("engine-connected:" + engine, "1");
    const adapters = nativeAdapters();
    const Adapter = agent.id === "qwen-code" ? QwenCodeAdapter : KimiCodeAdapter;
    expect(connectionManifest(engine).registryManaged).toBe(true);
    expect(adapters[engine]).toBeInstanceOf(Adapter);
    expect(registry.adapters()[0]).toBeInstanceOf(Adapter);
    const connections = new AgentConnections(store, adapters, connectionManifest, () => registry.adapters());
    expect(connections.ids().filter(id => id === engine)).toHaveLength(1);
    expect(await connections.adapters[engine].seedModels?.(sandbox.repo)).toMatchObject([{ id: "local", isDefault: true }]);
    await runNativeLogin(engine, { executable: command, execute: async () => 0 });
    expect(await readFile(command + ".jsonl.deleted", "utf8")).toBe("registry-session\nregistry-session\n");
    const cancelled = join(sandbox.directory, "cancelled");
    await writeFile(cancelled, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await expect(runNativeLogin(engine, { executable: cancelled, execute: async () => 0 })).rejects.toThrow("cb login " + engine);
    await registry.remove(agent.id);
    connections.syncRegistryAdapters();
    expect(connections.connected(engine)).toBe(true);
    expect(connectionManifest(engine)).toMatchObject({ binary: agent.command, registryManaged: false });
    expect(connections.ids()).toContain(engine);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test.each(packages)("$id probes the current version and detects revoked execute permission", async (agent) => {
  const sandbox = await fixture();
  try {
    await linkPackage(sandbox.directory, agent);
    const registry = new RegistryAgents({ directory: join(sandbox.directory, "agents"), searchPath: sandbox.directory, fetch: offline });
    const installed = await registry.install(agent.id);
    const adapter = registry.adapters()[0]!;
    expect((await adapter.probe()).version).toBe("1.2.3");
    const manifest = join(sandbox.directory, agent.name, "package.json");
    await writeFile(manifest, JSON.stringify({ ...await Bun.file(manifest).json(), version: "1.3.0" }));
    expect((await adapter.probe()).version).toBe("1.3.0");
    expect((await registry.list()).agents[0]).toMatchObject({ installedVersion: "1.3.0", hasUpdate: false });
    await chmod(installed.command, 0o644);
    expect((await adapter.probe()).available).toBe(false);
    await registry.remove(agent.id);
  } finally {
    await sandbox.cleanup();
  }
});

test.each([
  {
    failure: "Authentication required: Your current subscription does not have access to Kimi Code right now. Upgrade your plan to keep coding with Kimi Code: https://www.kimi.com/code/#pricing",
    expectsLogin: false,
    reason: "assinatura atual não dá acesso ao Kimi Code",
  },
  {
    failure: "Authentication required: OAuth token has expired",
    expectsLogin: true,
    reason: "/login acp:kimi-code",
  },
])("Kimi Code pauses a goal with the correct action after login for $failure", async ({ failure, expectsLogin, reason }) => {
  const sandbox = await fixture();
  const registry = new RegistryAgents({ directory: join(sandbox.directory, "agents"), searchPath: sandbox.directory, fetch: offline });
  try {
    await linkPackage(sandbox.directory, packages[1]!);
    const installed = await registry.install("kimi-code");
    const kimi = new KimiCodeAdapter({ ...installed, env: { REGISTRY_FIXTURE_AUTH_ERROR: failure } });
    const core = createCoordinator(
      new Store(join(sandbox.directory, "state/db")),
      await loadWorkspace(sandbox.repo),
      { ...fakeAdapters(), [kimi.id]: kimi },
    );
    try {
      await runNativeLogin(kimi.id, { executable: installed.command, execute: async () => 0 });
      await core.switch(kimi.id, { mode: "goal" });
      expect(await core.send("Check the project")).toBe(false);
      expect(core.loginRequests.map(request => request.engine)).toEqual(expectsLogin ? [kimi.id] : []);
      expect(core.goalStatus()?.status).toBe("paused");
      expect(core.goalStatus()?.pauseReason).toContain(reason);
    } finally {
      await core.shutdown();
    }
  } finally {
    await registry.remove("kimi-code");
    await sandbox.cleanup();
  }
});

test("a different kimi package keeps the registry runner and its login arguments", async () => {
  const sandbox = await fixture();
  try {
    await linkPackage(sandbox.directory, { ...packages[1]!, name: "unrelated" });
    const remote = {
      id: "kimi-code", name: "Kimi Code", version: "2.0.0",
      distribution: { npx: { package: "@moonshot-ai/kimi-code@2.0.0", args: ["acp"] } },
    };
    const registry = new RegistryAgents({
      directory: join(sandbox.directory, "agents"), searchPath: sandbox.directory,
      fetch: serveCatalogue(() => Response.json({ agents: [remote] })),
    });
    const installed = await registry.install("kimi-code");
    expect(installed.command).toBe("npx");
    expect(connectionManifest(installed.engine).loginArgs).toEqual(["-y", remote.distribution.npx.package, "login"]);
    await linkPackage(join(sandbox.directory, "local"), packages[1]!);
    const reloaded = new RegistryAgents({
      directory: join(sandbox.directory, "agents"), searchPath: join(sandbox.directory, "local"),
      fetch: serveCatalogue(() => Response.json({ agents: [{ ...remote, version: "1.2.3" }] })),
    });
    expect((await reloaded.list()).agents[0]).toMatchObject({ installedVersion: "2.0.0", hasUpdate: false });
    expect(await reloaded.install(remote.id)).toMatchObject({ command: "npx", version: "2.0.0" });
    await registry.remove(remote.id);
  } finally {
    await sandbox.cleanup();
  }
});

test("ACP connectors honor advertised resume and additional directories", () => {
  const options: SessionOptions = {
    actorId: "principal", mode: "auto", cwd: "/project", originCwd: "/project",
    roots: ["/project", "/other"], resume: "session", instructions: "",
  };
  const agent = { engine: "acp:kimi-code" as const, executable: "kimi", args: ["acp"] };
  const support = { sessionCapabilities: { resume: {}, additionalDirectories: {} } };
  expect(acpSessionRequest(agent, options, support, true)).toEqual({
    method: "session/resume", params: { cwd: "/project", additionalDirectories: ["/other"], sessionId: "session" },
  });
  expect(acpSessionRequest({ engine: "acp:qwen-code", executable: "qwen", args: ["--acp"] }, options, {}, true).method)
    .toBe("session/load");
});

test("delegates receive the CodeBun tool names exposed by their CLI", async () => {
  const sandbox = await fixture();
  const qwen = new FakeAdapter("acp:qwen-code");
  const kimi = new FakeAdapter("acp:kimi-code");
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    { ...fakeAdapters(), [qwen.id]: qwen, [kimi.id]: kimi },
  );
  try {
    for (const adapter of [qwen, kimi]) {
      const task = await core.spawn(core.main.id, { engine: adapter.id, prompt: "List agents" });
      expect((await core.waitTask(core.main.id, task.id)).state).toBe("completed");
      expect(adapter.sessions[0]?.options.instructions).toContain("mcp__codebun__list_agents");
    }
    expect(qwen.sessions[0]?.options.instructions).toContain("select:mcp__codebun__list_agents");
    expect(kimi.sessions[0]?.options.instructions).toContain("mcp__codebun__spawn_agent");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("/agent includes connected local connectors and respects availability", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const registry = new RegistryAgents({ directory: join(sandbox.directory, "agents"), searchPath: sandbox.directory, fetch: offline });
  try {
    for (const agent of packages) await linkPackage(sandbox.directory, agent);
    for (const agent of packages) await registry.install(agent.id);
    const connections = new AgentConnections(store, fakeAdapters(), connectionManifest, () => registry.adapters());
    connections.setConnected("codex", true);
    connections.setConnected("acp:qwen-code", true);
    const core = createCoordinator(store, await loadWorkspace(sandbox.repo), connections.adapters);
    core.engineEnabled = connections.connected;
    const modals: Modal[] = [];
    try {
      await runLocalCommand(core, "/agent", {
        modal: (modal) => modals.push(modal), selectTask() {}, async open() {}, async quit() {}, async login() {}, files() {},
      });
      expect(modals.at(-1)?.choices?.map(choice => choice.value)).toEqual(["codex", "acp:qwen-code"]);
    } finally {
      await core.shutdown();
    }
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});
