import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hasUserLightpanda } from "../src/adapters/browser/lightpanda-detection";
import { hasUserCodegraph } from "../src/adapters/codegraph/config";
import { connectionManifests, agentManifests, resolveEngineHome, agentManifest } from "../src/adapters/engines/manifest";
import {
  resolveAgentMcpConfigPaths,
} from "../src/adapters/mcp/external-config";
import { updateSources } from "../src/adapters/updates/updates";
import {
  buildAgentResources,
  skillTrigger,
} from "../src/adapters/workspace/agent-profile";
import { inheritedInstructions } from "../src/adapters/workspace/context";
import type { Extension } from "../src/adapters/workspace/extensions";
import { engines } from "../src/domain/types";
import { slashCommands } from "../src/presentation/commands/slash-commands";

const temporaryDirectories: string[] = [];
const previousCodexHome = process.env.CODEX_HOME;
const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

async function createSandboxDirectory(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousClaudeConfigDir === undefined)
    delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
  while (temporaryDirectories.length)
    await rm(temporaryDirectories.pop()!, { recursive: true, force: true });
});

test("every registered engine is declared in the manifest and derived adapter tables match it", async () => {
  expect(Object.keys(agentManifests).sort()).toEqual([...engines].sort());
  expect(updateSources.map((source) => source.engine).sort()).toEqual(
    [...engines].sort(),
  );
  for (const engine of engines) {
    const manifest = agentManifest(engine);
    expect(manifest.id).toBe(engine);
    expect(skillTrigger(engine, "audit")).toBe(`${manifest.skillPrefix}audit`);
    const updateSource = updateSources.find(
      (source) => source.engine === engine,
    );
    expect(updateSource?.bin).toBe(manifest.binary);
    expect(Boolean(updateSource?.latest)).toBe(Boolean(manifest.npmPackage));
    expect(Object.keys(connectionManifests[engine]).sort()).toEqual([
      "binary",
      "capabilities",
      "display",
      "homepage",
      "id",
      ...(manifest.install ? ["install"] : []),
      "loginArgs",
      "name",
      "vendor",
    ]);
    expect(connectionManifests[engine].display).toEqual(manifest.display);
    const nativeWindowIcon = join(import.meta.dir, "../desktop/native/assets/providers", manifest.display.icon);
    const phonePageIcon = join(import.meta.dir, "../assets/providers", manifest.display.icon);
    expect(await Bun.file(phonePageIcon).text()).toBe(await Bun.file(nativeWindowIcon).text());
  }
  expect(
    slashCommands().find((command) => command.name === "/agent")?.argumentHint,
  ).toBe(engines.join("|"));
});

test("resolveEngineHome honors customHome first, non-empty vendor environment variables second, and homedir fallback on empty values", () => {
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  expect(resolveEngineHome("codex")).toBe(join(homedir(), ".codex"));
  expect(resolveEngineHome("claude")).toBe(join(homedir(), ".claude"));
  expect(resolveEngineHome("antigravity")).toBe(join(homedir(), ".gemini"));
  expect(resolveEngineHome("cursor")).toBe(join(homedir(), ".cursor"));

  process.env.CODEX_HOME = "";
  process.env.CLAUDE_CONFIG_DIR = "";
  expect(resolveEngineHome("codex")).toBe(join(homedir(), ".codex"));
  expect(resolveEngineHome("claude")).toBe(join(homedir(), ".claude"));

  process.env.CODEX_HOME = "/env/codex-home";
  process.env.CLAUDE_CONFIG_DIR = "/env/claude-home";
  expect(resolveEngineHome("codex")).toBe("/env/codex-home");
  expect(resolveEngineHome("claude")).toBe("/env/claude-home");
  expect(resolveEngineHome("codex", "")).toBe("/env/codex-home");
  expect(resolveEngineHome("codex", "/override/home")).toBe(
    "/override/home/.codex",
  );
  expect(resolveEngineHome("claude", "/override/home")).toBe(
    "/override/home/.claude",
  );
});

test("MCP path resolution walks Codex project ancestors", async () => {
  const sandbox = await createSandboxDirectory("codebun-manifest-mcp-");
  const customCodexDir = join(sandbox, "codex-env");
  const repository = join(sandbox, "repo");
  const nestedPackage = join(repository, "packages/web");
  await mkdir(join(repository, ".git"), { recursive: true });
  await mkdir(nestedPackage, { recursive: true });
  await mkdir(customCodexDir, { recursive: true });

  process.env.CODEX_HOME = customCodexDir;
  expect(await resolveAgentMcpConfigPaths("codex", [nestedPackage])).toEqual({
    format: "toml",
    paths: [
      join(customCodexDir, "config.toml"),
      join(nestedPackage, ".codex/config.toml"),
      join(repository, "packages/.codex/config.toml"),
      join(repository, ".codex/config.toml"),
    ],
  });
});

test("Lightpanda and CodeGraph share vendor home environment resolution unless customHome overrides it", async () => {
  const sandbox = await createSandboxDirectory("codebun-manifest-env-");
  const customClaudeDir = join(sandbox, "claude-env");
  const repository = join(sandbox, "repo");
  const isolatedHome = join(sandbox, "isolated-home");
  await mkdir(customClaudeDir, { recursive: true });
  await mkdir(repository, { recursive: true });
  await mkdir(isolatedHome, { recursive: true });

  process.env.CLAUDE_CONFIG_DIR = customClaudeDir;
  await writeFile(
    join(customClaudeDir, "settings.json"),
    JSON.stringify({
      mcpServers: {
        lightpanda: { command: "lightpanda" },
        codegraph: { command: "codegraph" },
      },
    }),
  );
  const sessionOptions = { cwd: repository, originCwd: repository };
  expect(await hasUserLightpanda("claude", sessionOptions)).toBe(true);
  expect(await hasUserCodegraph("claude", sessionOptions)).toBe(true);
  expect(await hasUserLightpanda("claude", sessionOptions, isolatedHome)).toBe(
    false,
  );
  expect(await hasUserCodegraph("claude", sessionOptions, isolatedHome)).toBe(
    false,
  );
});

test("MCP detection checks the original project when running in a worktree", async () => {
  const home = await createSandboxDirectory("codebun-manifest-project-");
  const originCwd = join(home, "project");
  const cwd = join(home, "worktree");
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      projects: {
        [originCwd]: {
          mcpServers: {
            browser: { command: "lightpanda" },
            graph: { command: "codegraph" },
          },
        },
      },
    }),
  );
  for (const hasServer of [hasUserCodegraph, hasUserLightpanda]) {
    expect(await hasServer("claude", { cwd, originCwd }, home)).toBe(true);
    expect(await hasServer("claude", { cwd, originCwd: cwd }, home)).toBe(false);
  }
});

test("Lightpanda skips invalid TOML while CodeGraph reports it", async () => {
  const home = await createSandboxDirectory("codebun-manifest-toml-");
  const cwd = join(home, "project");
  const session = { cwd, originCwd: cwd };
  await mkdir(join(home, ".codex"));
  await mkdir(join(cwd, ".codex"), { recursive: true });
  await writeFile(join(home, ".codex/config.toml"), "[invalid");
  await writeFile(join(cwd, ".codex/config.toml"), "[mcp_servers.lightpanda]");
  expect(await hasUserLightpanda("codex", session, home)).toBe(true);
  await expect(hasUserCodegraph("codex", session, home)).rejects.toThrow();
});

test("an explicit MCP server takes precedence over malformed JSON configuration", async () => {
  const home = await createSandboxDirectory("codebun-manifest-json-");
  const session = { cwd: home, originCwd: home };
  await mkdir(join(home, ".claude"));
  await writeFile(join(home, ".claude/settings.json"), "{");
  expect(await hasUserLightpanda("claude", session, home)).toBe(false);
  await expect(hasUserCodegraph("claude", session, home)).rejects.toThrow(
    "Cannot inspect agent MCP configuration",
  );
  const mcp = { codegraph: { type: "stdio" as const, command: "codegraph" } };
  expect(await hasUserCodegraph("claude", { ...session, mcp }, home)).toBe(true);
});

test("profile instruction files omit personal overrides while worktree inheritance preserves them", async () => {
  const sandbox = await createSandboxDirectory("codebun-manifest-instructions-");
  const origin = join(sandbox, "origin");
  const execution = join(sandbox, "execution");
  await mkdir(join(origin, ".cursor/rules"), { recursive: true });
  await mkdir(execution, { recursive: true });
  await writeFile(join(origin, "AGENTS.override.md"), "CODEX_LOCAL_OVERRIDE");
  await writeFile(join(origin, "CLAUDE.local.md"), "CLAUDE_LOCAL_OVERRIDE");
  await writeFile(join(origin, "GEMINI.md"), "ANTIGRAVITY_RULE");
  await writeFile(join(origin, ".cursor/rules/style.mdc"), "CURSOR_RULE");

  const candidateInventory: Extension[] = [
    "AGENTS.md",
    "AGENTS.override.md",
    "CLAUDE.md",
    "CLAUDE.local.md",
    "GEMINI.md",
    ".cursorrules",
    ".cursor/rules/style.mdc",
  ].map((filename) => ({
    kind: "instruction",
    name: filename,
    path: join(origin, filename),
    origin: "origin",
    status: "scope",
  }));

  expect(
    buildAgentResources({
      engine: "codex",
      inventory: candidateInventory,
    }).instructions.map((instruction) => instruction.name),
  ).toEqual(["AGENTS.md"]);
  expect(
    buildAgentResources({
      engine: "claude",
      inventory: candidateInventory,
    }).instructions.map((instruction) => instruction.name),
  ).toEqual(["CLAUDE.md"]);

  expect(await inheritedInstructions("codex", origin, execution)).toContain(
    "CODEX_LOCAL_OVERRIDE",
  );
  expect(await inheritedInstructions("claude", origin, execution)).toContain(
    "CLAUDE_LOCAL_OVERRIDE",
  );
  expect(
    await inheritedInstructions("antigravity", origin, execution),
  ).toContain("ANTIGRAVITY_RULE");
  expect(await inheritedInstructions("cursor", origin, execution)).toContain(
    "CURSOR_RULE",
  );
});
