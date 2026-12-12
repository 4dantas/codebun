import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildAgentResources, skillTrigger } from "../../src/adapters/workspace/agent-profile";
import { inventory, type Extension } from "../../src/adapters/workspace/extensions";
import { loadWorkspace } from "../../src/adapters/workspace/load";
import type { EngineId } from "../../src/domain/types";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { Host } from "../src/host/host";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

const file = (kind: Extension["kind"], name: string, origin = "repo"): Extension => ({
  kind,
  name,
  path: `/${name}`,
  origin,
  status: "x",
});

test("skills are called with $ in codex and / elsewhere", () => {
  expect(skillTrigger("codex", "review")).toBe("$review");
  for (const engine of ["claude", "antigravity", "cursor"] as const)
    expect(skillTrigger(engine, "review")).toBe("/review");
  const resources = buildAgentResources({ engine: "codex", inventory: [file("skill", "imagegen")] });
  expect(resources.skills[0]).toMatchObject({ name: "imagegen", trigger: "$imagegen", scope: "workspace" });
  expect(buildAgentResources({ engine: "claude", inventory: [file("skill", "init", "user claude")] }).skills[0]).toMatchObject({
    trigger: "/init",
    scope: "user",
  });
});

test("each engine keeps its own instruction files and traits", () => {
  const mixed = [
    file("instruction", "AGENTS.md"),
    file("instruction", "CLAUDE.md"),
    file("instruction", "GEMINI.md"),
    file("instruction", ".cursor/rules/a.mdc"),
    file("instruction", ".cursorrules"),
  ];
  const names = (engine: EngineId) => buildAgentResources({ engine, inventory: mixed }).instructions.map((item) => item.name);
  expect(names("codex")).toEqual(["AGENTS.md"]);
  expect(names("claude")).toEqual(["CLAUDE.md"]);
  expect(names("antigravity")).toEqual(["AGENTS.md", "GEMINI.md"]);
  expect(names("cursor")).toEqual(["AGENTS.md", ".cursor/rules/a.mdc", ".cursorrules"]);
  const traits = (engine: EngineId) => buildAgentResources({ engine, inventory: [] }).particularities.map((item) => item.id);
  expect(traits("claude")).toContain("memory");
  expect(traits("codex")).toContain("collab");
  expect(traits("antigravity")).toContain("multiroot");
  expect(traits("cursor")).toContain("modes");
  expect(traits("cursor")).not.toContain("collab");
});

test("native session resources merge with disk ones without duplicates", () => {
  const resources = buildAgentResources({
    engine: "claude",
    inventory: [file("skill", "simplify"), file("mcp", "lp")],
    native: {
      skill: [{ kind: "skill", name: "simplify", origin: "workspace", status: "n" }, { kind: "skill", name: "loop", origin: "builtin", status: "n", description: "Run on an interval" }],
      command: [{ kind: "command", name: "compact", origin: "native", status: "Compactar" }],
      mcp: [{ kind: "mcp", name: "lp", origin: "native", status: "ok" }],
    },
  });
  expect(resources.skills.map((skill) => skill.name)).toEqual(["simplify", "loop"]);
  expect(resources.skills[1]?.description).toBe("Run on an interval");
  expect(resources.skills[1]?.scope).toBe("native");
  expect(resources.commands).toEqual([{ name: "compact", description: "Compactar", native: true }]);
  expect(resources.mcp.map((server) => server.name)).toEqual(["lp"]);

  const codex = buildAgentResources({
    engine: "codex",
    inventory: [{ kind: "skill", name: "checks", path: "/repo/.codex/skills/checks", origin: "repo", status: "x" }],
    native: {
      skill: [{ kind: "skill", name: "checks", path: "/repo/.codex/skills/checks", origin: "/repo", status: "Anunciada" }],
    },
  });
  expect(codex.skills).toHaveLength(1);
  expect(codex.skills[0]?.scope).toBe("workspace");
  expect(codex.particularities.find((trait) => trait.id === "ultracode")?.description.en).toContain("Reasoning summary");
});

test("inventory finds cursor rules", async () => {
  const f = await fixture();
  cleanup.push(f.cleanup);
  await mkdir(join(f.repo, ".cursor/rules"), { recursive: true });
  await writeFile(join(f.repo, ".cursor/rules/style.mdc"), "x");
  await writeFile(join(f.repo, ".cursorrules"), "x");
  const workspace = await loadWorkspace(f.repo);
  const instructionNames = (await inventory(workspace, "cursor")).filter((resource) => resource.kind === "instruction").map((resource) => resource.name);
  expect(instructionNames).toContain(".cursor/rules/style.mdc");
  expect(instructionNames).toContain(".cursorrules");
  expect((await inventory(workspace, "codex")).some((resource) => resource.name === ".cursorrules")).toBe(false);
});

test("the host answers agentResources from disk skills", async () => {
  const f = await fixture();
  cleanup.push(f.cleanup);
  await mkdir(join(f.repo, ".codex/skills/zz-demo"), { recursive: true });
  await writeFile(join(f.repo, ".codex/skills/zz-demo/SKILL.md"), "---\nname: zz-demo\ndescription: Draw a demo chart\n---\n# demo");
  await mkdir(join(f.repo, ".claude/skills/zz-claude"), { recursive: true });
  await writeFile(join(f.repo, ".claude/skills/zz-claude/SKILL.md"), "# demo");
  await writeFile(join(f.repo, "AGENTS.md"), "rules");
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: f.repo,
    welcome: false,
    native: fakeAdapters(),
    statePath: join(f.directory, "state/db"),
    plugins: [],
    rtk: { executable: null, home: join(f.directory, "home") },
    browser: { executable: null, home: join(f.directory, "home") },
    codegraph: { executable: null, home: join(f.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    zoom() {},
    emit() {},
  });
  await host.start();
  cleanup.push(() => host.shutdown());
  const codex = await host.handlers.agentResources({ engine: "codex" });
  expect(codex.engine).toBe("codex");
  expect(codex.skills.find((skill) => skill.name === "zz-demo")?.trigger).toBe("$zz-demo");
  expect(codex.skills.find((skill) => skill.name === "zz-demo")?.description).toBe("Draw a demo chart");
  expect(codex.skills.some((skill) => skill.name === "zz-claude")).toBe(false);
  expect(codex.instructions.map((instruction) => instruction.name)).toContain("AGENTS.md");
  const claude = await host.handlers.agentResources({ engine: "claude" });
  expect(claude.skills.find((skill) => skill.name === "zz-claude")?.trigger).toBe("/zz-claude");
  expect(claude.particularities.some((trait) => trait.id === "subagents")).toBe(true);
  const current = await host.handlers.agentResources({});
  expect(current.engine).toBe(host.core.conversation.engine);
});
