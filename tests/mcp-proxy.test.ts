import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as toml from "@iarna/toml";
import {
  activeManagedMcps,
  activeManagedSkills,
  installManagedSkill,
  listManagedMcps,
  listManagedSkills,
  readManagedSkill,
  removeManagedMcp,
  removeManagedSkill,
  toggleManagedMcp,
  toggleManagedSkill,
  upsertManagedMcp,
} from "../src/adapters/mcp/registry";
import {
  connectExternalTarget,
  disconnectExternalTarget,
  inspectExternalTarget,
  listExternalTargets,
} from "../src/adapters/mcp/external-config";
import { McpProxyHub } from "../src/adapters/mcp/proxy";
import { registryRoot } from "../src/adapters/mcp/registry-files";

const tempDirs: string[] = [];
const prevCodebunHome = process.env.CODEBUN_HOME;
const prevRegistryDirectory = process.env.CODEBUN_REGISTRY_DIR;
const prevSecretStore = process.env.CODEBUN_SECRET_STORE;

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  process.env.CODEBUN_REGISTRY_DIR = await makeTempDir("codebun-mcp-test-");
  process.env.CODEBUN_SECRET_STORE = "file";
});

afterEach(async () => {
  if (prevSecretStore === undefined) delete process.env.CODEBUN_SECRET_STORE;
  else process.env.CODEBUN_SECRET_STORE = prevSecretStore;
  if (prevCodebunHome === undefined) delete process.env.CODEBUN_HOME;
  else process.env.CODEBUN_HOME = prevCodebunHome;
  if (prevRegistryDirectory === undefined) delete process.env.CODEBUN_REGISTRY_DIR;
  else process.env.CODEBUN_REGISTRY_DIR = prevRegistryDirectory;
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("the registry directory falls back to the legacy environment variable", async () => {
  const legacyDirectory = await makeTempDir("codebun-legacy-registry-");
  const registryDirectory = await makeTempDir("codebun-registry-");
  delete process.env.CODEBUN_REGISTRY_DIR;
  process.env.CODEBUN_HOME = legacyDirectory;
  expect(registryRoot()).toBe(legacyDirectory);
  process.env.CODEBUN_REGISTRY_DIR = registryDirectory;
  expect(registryRoot()).toBe(registryDirectory);
});

test("MCP and skills registry stores, scopes, toggles and deletes in its configured directory", async () => {
  const home = await makeTempDir("codebun-reg-");
  process.env.CODEBUN_REGISTRY_DIR = home;
  const projectA = join(home, "proj-a");
  const projectB = join(home, "proj-b");

  await expect(
    upsertManagedMcp({
      name: "codebun",
      enabled: true,
      scope: "global",
      transport: "stdio",
      command: "echo",
    }),
  ).rejects.toThrow();

  const savedGlobal = await upsertManagedMcp({
    name: "context7",
    enabled: true,
    scope: "global",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    description: "Docs lookup",
  });
  expect(savedGlobal.name).toBe("context7");

  await upsertManagedMcp({
    name: "proj-only",
    enabled: true,
    scope: "project",
    projectPath: projectA,
    transport: "http",
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer secret" },
  });

  expect(await listManagedMcps()).toHaveLength(2);
  expect(Object.keys(await activeManagedMcps(projectA)).sort()).toEqual(["context7", "proj-only"]);
  expect(Object.keys(await activeManagedMcps(projectB))).toEqual(["context7"]);

  await toggleManagedMcp("context7", false);
  expect(Object.keys(await activeManagedMcps(projectB))).toEqual([]);

  await removeManagedMcp("proj-only");
  expect((await listManagedMcps()).map((m) => m.name)).toEqual(["context7"]);

  const skillDir = join(home, "source-skill");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: clean-diff\ndescription: Review diffs cleanly\n---\n\nAlways check diff line ranges.",
    "utf8",
  );

  const installedFromPath = await installManagedSkill({ sourcePath: skillDir });
  expect(installedFromPath).toMatchObject({
    name: "clean-diff",
    description: "Review diffs cleanly",
    enabled: true,
  });

  await installManagedSkill({
    name: "api-design",
    content: "---\ndescription: REST API style\n---\nUse consistent status codes.",
  });

  expect((await listManagedSkills()).map((s) => s.name)).toEqual(["api-design", "clean-diff"]);
  expect((await activeManagedSkills()).map((s) => s.name)).toEqual(["api-design", "clean-diff"]);
  expect((await readManagedSkill("clean-diff")).content).toContain("Always check diff line ranges.");

  await toggleManagedSkill("api-design", false);
  expect((await activeManagedSkills()).map((s) => s.name)).toEqual(["clean-diff"]);
  await removeManagedSkill("api-design");
  expect((await listManagedSkills()).map((s) => s.name)).toEqual(["clean-diff"]);
});

test("external-config safely connects and disconnects Claude, Codex, Antigravity and Cursor preserving existing settings", async () => {
  const home = await makeTempDir("codebun-ext-");
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });
  await mkdir(join(home, ".cursor"), { recursive: true });

  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "foo", args: [] } } }),
    "utf8",
  );
  await writeFile(
    join(home, ".codex", "config.toml"),
    'model = "gpt-6.2-sol"\n\n[mcp_servers.other]\ncommand = "bar"\n',
    "utf8",
  );
  await writeFile(
    join(home, ".gemini", "antigravity", "mcp_config.json"),
    JSON.stringify({ mcpServers: { keep: { url: "https://keep.local" } } }),
    "utf8",
  );
  await writeFile(
    join(home, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
    "utf8",
  );

  const inv = { command: "/usr/local/bin/cb", args: [] };
  const initial = await listExternalTargets(home);
  expect(initial.every((t) => t.detected && !t.connected)).toBe(true);

  for (const id of ["claude", "codex", "antigravity", "cursor"] as const) {
    const connected = await connectExternalTarget(id, inv, home);
    expect(connected.connected).toBe(true);
  }

  const claudeJson = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
  expect(claudeJson.theme).toBe("dark");
  expect(claudeJson.mcpServers.existing).toEqual({ command: "foo", args: [] });
  expect(claudeJson.mcpServers["codebun-proxy"]).toEqual({
    command: "/usr/local/bin/cb",
    args: ["mcp-proxy"],
  });

  const codexToml = toml.parse(await readFile(join(home, ".codex", "config.toml"), "utf8")) as any;
  expect(codexToml.model).toBe("gpt-6.2-sol");
  expect(codexToml.mcp_servers.other.command).toBe("bar");
  expect(codexToml.mcp_servers["codebun-proxy"]).toEqual({
    command: "/usr/local/bin/cb",
    args: ["mcp-proxy"],
  });

  for (const id of ["claude", "codex", "antigravity", "cursor"] as const) {
    const disconnected = await disconnectExternalTarget(id, home);
    expect(disconnected.connected).toBe(false);
  }

  const afterClaude = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
  expect(afterClaude.mcpServers["codebun-proxy"]).toBeUndefined();
  expect(afterClaude.mcpServers.existing).toEqual({ command: "foo", args: [] });
});

test("McpProxyHub namespaces upstream tools, isolates failures, routes calls, and serves CodeBun skills", async () => {
  const home = await makeTempDir("codebun-proxy-");
  process.env.CODEBUN_REGISTRY_DIR = home;

  await upsertManagedMcp({
    name: "docs",
    enabled: true,
    scope: "global",
    transport: "stdio",
    command: "mock-docs",
  });
  await upsertManagedMcp({
    name: "broken",
    enabled: true,
    scope: "global",
    transport: "stdio",
    command: "mock-broken",
  });
  await installManagedSkill({
    name: "tdd",
    content: "---\ndescription: Red-Green-Refactor\n---\nAlways write the failing test first.",
  });

  const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
  const hub = new McpProxyHub({
    cwd: home,
    connectUpstream: async (name) => {
      if (name === "broken") throw new Error("Failed to spawn mock-broken");
      return {
        listTools: async () => ({
          tools: [
            {
              name: "search",
              description: "Search docs",
              inputSchema: { type: "object", properties: { q: { type: "string" } } },
            },
          ],
        }),
        callTool: async (params) => {
          calls.push(params);
          return { content: [{ type: "text", text: `result for ${String(params.arguments?.q)}` }] };
        },
        listResources: async () => ({
          resources: [{ uri: "docs://guide", name: "Guide" }],
        }),
        readResource: async ({ uri }) => ({
          contents: [{ uri, text: "Guide contents" }],
        }),
      };
    },
  });

  try {
    const tools = await hub.listAggregatedTools();
    expect(tools.map((t) => t.name)).toEqual([
      "codebun_list_skills",
      "codebun_read_skill",
      "docs__search",
    ]);
    expect(hub.errors.get("broken")).toContain("Failed to spawn mock-broken");

    const routed = await hub.invokeTool("docs__search", { q: "heroui" });
    expect(calls).toEqual([{ name: "search", arguments: { q: "heroui" } }]);
    expect(routed.content[0]).toEqual({ type: "text", text: "result for heroui" });

    const listedSkills = await hub.invokeTool("codebun_list_skills", {});
    expect((listedSkills.content[0] as { text: string }).text).toContain("tdd");

    const readSkill = await hub.invokeTool("codebun_read_skill", { name: "tdd" });
    expect((readSkill.content[0] as { text: string }).text).toContain(
      "Always write the failing test first.",
    );

    const prompts = await hub.listSkillPrompts();
    expect(prompts).toEqual([{ name: "skill:tdd", description: "Red-Green-Refactor" }]);
    const promptBody = await hub.getSkillPrompt("skill:tdd");
    expect(promptBody.messages[0]?.content.text).toContain(
      "Always write the failing test first.",
    );

    const resources = await hub.listAggregatedResources();
    expect(resources).toEqual([{ uri: "docs://guide", name: "Guide" }]);
    const readRes = await hub.readAggregatedResource("docs://guide");
    expect(readRes.contents[0]).toEqual({ uri: "docs://guide", text: "Guide contents" });
  } finally {
    await hub.close();
  }
});

test("external-config reports why an existing config cannot be read", async () => {
  const home = await mkdtemp(join(tmpdir(), "codebun-broken-config-"));
  await mkdir(join(home, ".codex"), { recursive: true });
  await writeFile(join(home, ".codex", "config.toml"), "[unterminated");
  const status = await inspectExternalTarget("codex", home);
  expect(status.connected).toBe(false);
  expect(status.error).toBeTruthy();
  await rm(home, { recursive: true, force: true });
});
