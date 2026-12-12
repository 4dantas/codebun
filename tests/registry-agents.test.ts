import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { agentManifest, connectionManifest } from "../src/adapters/engines/manifest";
import { chooseLaunch, parseRegistry } from "../src/adapters/engines/registry/catalog";
import { RegistryAgents } from "../src/adapters/engines/registry/registry-agents";
import { Store } from "../src/adapters/storage/store";
import { AgentConnections } from "../src/application/agent-connections";
import { isEngine, type EngineEvent, type SessionOptions } from "../src/domain/types";
import { createCoordinator } from "../src/composition/local-coordinator";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { FakeAdapter, fakeAdapters, fixture, until } from "./helpers";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const previousEnvironment = {
  CODEBUN_STATE_DIR: process.env.CODEBUN_STATE_DIR,
  CODEBUN_REGISTRY_DIR: process.env.CODEBUN_REGISTRY_DIR,
  CODEBUN_SECRET_STORE: process.env.CODEBUN_SECRET_STORE,
};
let sandbox: string;
let server: ReturnType<typeof Bun.serve>;
let registryDocument: object;
let releaseStalledDownload: () => void = () => {};
const archives = new Map<string, Buffer>();

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;

async function packAgent(name: string, greeting: string) {
  const staging = join(sandbox, `pack-${name}`);
  await mkdir(staging, { recursive: true });
  const script = join(staging, "fake-agent");
  const log = join(sandbox, "agent-calls.jsonl");
  await writeFile(
    script,
    `#!/bin/sh\nREGISTRY_FIXTURE_GREETING=${quote(greeting)} exec ${quote(process.execPath)} ${quote(resolve(import.meta.dir, "fixtures/registry-acp.ts"))} ${quote(log)} "$@"\n`,
  );
  await chmod(script, 0o755);
  const archive = join(sandbox, `${name}.tar.gz`);
  const packed = Bun.spawnSync(["tar", "-czf", archive, "-C", staging, "."]);
  expect(packed.exitCode).toBe(0);
  const bytes = await readFile(archive);
  archives.set(`/${name}.tar.gz`, bytes);
  return { archive: url(`/${name}.tar.gz`), sha256: sha256(bytes) };
}

function registryWith(version: string, target: { archive: string; sha256?: string }) {
  return {
    version: "1.0.0",
    agents: [
      {
        id: "fixture-agent",
        name: "Fixture Agent",
        version,
        description: "Offline ACP agent for tests",
        authors: ["CodeBun tests"],
        website: "https://example.test/fixture",
        distribution: {
          binary: { "linux-x86_64": { ...target, cmd: "./fake-agent", args: ["--acp"] } },
        },
      },
      {
        id: "runner-agent",
        name: "Runner Agent",
        version: "2.0.0",
        description: "Started through npx",
        authors: ["Someone Else"],
        distribution: { npx: { package: "runner-agent@2.0.0", args: ["acp"], env: { RUNNER_MODE: "acp" } } },
      },
    ],
  };
}

function registryAgents() {
  return new RegistryAgents({
    directory: join(sandbox, "agents"),
    registryUrl: url("/registry.json"),
    platform: "linux",
    arch: "x64",
  });
}

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "codebun-registry-agents-"));
  process.env.CODEBUN_STATE_DIR = join(sandbox, "state");
  process.env.CODEBUN_REGISTRY_DIR = join(sandbox, "registry");
  process.env.CODEBUN_SECRET_STORE = "file";
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/registry.json") return Response.json(registryDocument);
      if (path === "/stalled.tar.gz")
        return new Response(
          new ReadableStream({
            start: (controller) => {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              releaseStalledDownload = () => controller.close();
            },
          }),
        );
      const archive = archives.get(path);
      return archive ? new Response(new Uint8Array(archive)) : new Response("missing", { status: 404 });
    },
  });
});

afterAll(async () => {
  server.stop(true);
  for (const [key, value] of Object.entries(previousEnvironment))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  await rm(sandbox, { recursive: true, force: true });
});

test("the registry parser keeps valid agents and drops unsafe ids and floating packages", async () => {
  const agents = parseRegistry(
    JSON.parse(await readFile(join(import.meta.dir, "fixtures/acp-registry.json"), "utf8")),
  );
  expect(agents.map((agent) => agent.id)).toEqual(["amp-acp", "gemini", "fast-agent"]);
  const amp = agents[0]!;
  expect(chooseLaunch(amp, "linux-x86_64")).toMatchObject({ kind: "binary", target: { cmd: "amp-acp" } });
  expect(chooseLaunch(agents[1]!, "linux-x86_64")?.kind).toBe("npx");
  expect(chooseLaunch(agents[2]!, "linux-x86_64")?.kind).toBe("uvx");
  expect(chooseLaunch(amp, "freebsd-x86_64")).toBeUndefined();
  expect(isEngine("acp:amp-acp")).toBe(true);
  expect(isEngine("acp:../escape")).toBe(false);
  expect(agentManifest("acp:never-installed").name).toBe("never-installed");
  const unsafeVersions = ["..", ".", "1.0/../..", "../1"].map((version) => ({ ...amp, version, distribution: { npx: { package: "pkg@1.0.0" } } }));
  expect(parseRegistry({ agents: unsafeVersions })).toEqual([]);
});

test("an agent installs from the registry with its SHA-256 checked, opens an ACP session only while connected, and is removed", async () => {
  registryDocument = registryWith("1.0.0", await packAgent("agent-v1", "v1"));
  const registry = registryAgents();
  const catalogue = await registry.list("tests");
  expect(catalogue.error).toBeUndefined();
  expect(catalogue.agents.map((agent) => agent.id)).toEqual(["fixture-agent"]);
  expect((await registry.list("someone npx")).agents.map((agent) => agent.id)).toEqual(["runner-agent"]);
  expect((await registry.list("nothing-matches")).agents).toEqual([]);
  expect((await registry.list("runner")).agents[0]).toMatchObject({ distribution: "npx", hasUpdate: false });

  const installed = await registry.install("fixture-agent");
  expect(installed).toMatchObject({ engine: "acp:fixture-agent", version: "1.0.0", distribution: "binary", args: ["--acp"] });
  expect(installed.command).toBe(join(sandbox, "agents", "fixture-agent", "1.0.0", "fake-agent"));
  expect((await registry.list("fixture")).agents[0]).toMatchObject({ installedVersion: "1.0.0", hasUpdate: false });
  expect(agentManifest("acp:fixture-agent")).toMatchObject({ name: "Fixture Agent", vendor: "CodeBun tests" });

  const store = new Store(join(sandbox, "state", "codebun.db"));
  const connections = new AgentConnections(store, fakeAdapters(), connectionManifest, () => registry.adapters());
  expect(connections.ids()).toContain("acp:fixture-agent");
  const status = (await connections.status()).find((agent) => agent.id === "acp:fixture-agent");
  expect(status).toMatchObject({ name: "Fixture Agent", connected: false, probe: { available: true, version: "1.0.0" } });

  const events: EngineEvent[] = [];
  const options: SessionOptions = {
    actorId: "registry-test",
    cwd: sandbox,
    originCwd: sandbox,
    roots: [sandbox],
    mode: "code",
    instructions: "Fixture instructions",
  };
  const sink = { emit: (event: EngineEvent) => events.push(event), ask: async () => ({ allow: false }) };
  const adapter = connections.adapters["acp:fixture-agent"];
  await expect(adapter.open(options, sink)).rejects.toThrow("Fixture Agent");
  connections.setConnected("acp:fixture-agent", true);
  const session = await adapter.open(options, sink);
  try {
    expect(session.engine).toBe("acp:fixture-agent");
    expect(await session.turn("ping")).toEqual({ text: "v1: ping", status: "completed" });
  } finally {
    await session.close();
  }
  const calls = (await readFile(join(sandbox, "agent-calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(calls.at(-1)).toEqual({ args: ["--acp"], greeting: "v1" });

  await registry.remove("fixture-agent");
  expect(existsSync(join(sandbox, "agents", "fixture-agent"))).toBe(false);
  await connections.status();
  expect(connections.ids()).not.toContain("acp:fixture-agent");
  store.close();
});

test("a failed checksum or a cancelled update keeps the version already installed", async () => {
  const first = await packAgent("keep-v1", "kept");
  registryDocument = registryWith("1.0.0", first);
  const registry = registryAgents();
  await registry.install("fixture-agent");

  const second = await packAgent("keep-v2", "newer");
  registryDocument = registryWith("2.0.0", { archive: second.archive, sha256: "0".repeat(64) });
  await registry.list();
  expect((await registry.list("fixture")).agents[0]).toMatchObject({ installedVersion: "1.0.0", hasUpdate: true });
  await expect(registry.install("fixture-agent")).rejects.toThrow("SHA-256");
  expect(registry.installed()[0]).toMatchObject({ version: "1.0.0" });
  expect((await registry.list("fixture")).agents[0]?.installError).toContain("SHA-256");

  registryDocument = registryWith("3.0.0", { archive: url("/stalled.tar.gz") });
  await registry.list();
  const pending = registry.install("fixture-agent");
  await Bun.sleep(50);
  expect((await registry.list("fixture")).agents[0]?.isInstalling).toBe(true);
  registry.cancel("fixture-agent");
  releaseStalledDownload();
  await expect(pending).rejects.toThrow();
  const kept = registry.installed()[0]!;
  expect(kept.version).toBe("1.0.0");
  expect(existsSync(kept.command)).toBe(true);
  expect((await registry.list("fixture")).agents[0]?.installError).toBeUndefined();

  registryDocument = registryWith("2.0.0", second);
  await registry.list();
  expect((await registry.install("fixture-agent")).version).toBe("2.0.0");
  expect(existsSync(join(sandbox, "agents", "fixture-agent", "1.0.0"))).toBe(false);
  await registry.remove("fixture-agent");
});

test("an npx agent is recorded with its pinned package and starts through the runner", async () => {
  registryDocument = registryWith("1.0.0", await packAgent("npx-sibling", "unused"));
  const registry = registryAgents();
  const installed = await registry.install("runner-agent");
  expect(installed).toMatchObject({
    distribution: "npx",
    command: "npx",
    args: ["-y", "runner-agent@2.0.0", "acp"],
    env: { RUNNER_MODE: "acp" },
  });
  expect(registry.installed().map((agent) => agent.id)).toEqual(["runner-agent"]);
  await registry.remove("runner-agent");
});

test("an unreachable registry still lists the agents already installed", async () => {
  registryDocument = registryWith("1.0.0", await packAgent("offline", "offline"));
  const registry = registryAgents();
  await registry.install("fixture-agent");
  const offline = new RegistryAgents({
    directory: join(sandbox, "agents"),
    registryUrl: url("/missing-registry.json"),
  });
  const catalogue = await offline.list();
  expect(catalogue.error).toContain("404");
  expect(catalogue.agents).toEqual([
    expect.objectContaining({ id: "fixture-agent", installedVersion: "1.0.0", hasUpdate: false }),
  ]);
  await registry.remove("fixture-agent");
});

test("spawn_agent delegates to an installed registry engine by its acp id", async () => {
  const repository = await fixture();
  const adapters = { ...fakeAdapters(), "acp:fixture-agent": new FakeAdapter("acp:fixture-agent") };
  const store = new Store(join(repository.directory, "state/db"));
  const core = createCoordinator(store, await loadWorkspace(repository.repo), adapters);
  try {
    expect(core.availableEngines()).toContain("acp:fixture-agent");
    expect(core.orchestration()).toContain("acp:fixture-agent");
    const task = await core.spawn(core.main.id, { engine: "acp:fixture-agent", prompt: "inspect" });
    expect(task.engine).toBe("acp:fixture-agent");
    await until(() => adapters["acp:fixture-agent"].sessions.length === 1);
    expect(adapters["acp:fixture-agent"].sessions[0]!.prompts.join("\n")).toContain("inspect");
    await expect(core.spawn(core.main.id, { engine: "acp:not-installed", prompt: "x" })).rejects.toThrow(
      "not-installed",
    );
  } finally {
    await core.shutdown();
    await repository.cleanup();
  }
});

test("typing a search filters the registry already read instead of downloading it again", async () => {
  registryDocument = registryWith("1.0.0", await packAgent("search", "search"));
  let downloads = 0;
  const registry = new RegistryAgents({
    directory: join(sandbox, "search-agents"),
    registryUrl: url("/registry.json"),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      downloads++;
      return fetch(input, init);
    }) as typeof fetch,
  });
  await registry.list();
  for (const query of ["f", "fi", "fixture"]) await registry.list(query);
  expect(downloads).toBe(1);
  await registry.list();
  expect(downloads).toBe(2);
});
