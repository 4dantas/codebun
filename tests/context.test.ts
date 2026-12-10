import { test, expect } from "bun:test";
import { fixture } from "./helpers";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  inheritedInstructions,
  codexOriginOverrides,
} from "../src/adapters/workspace/context";
test("worktree instructions keep origin scope and do not import sibling or other-engine rules", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.repo, "AGENTS.md"), "ORIGIN_RULE");
    await writeFile(join(f.repo, "CLAUDE.md"), "CLAUDE_ONLY");
    await writeFile(join(f.repo, "GEMINI.md"), "GEMINI_ONLY");
    const execution = join(f.directory, "tree");
    await mkdir(execution);
    const text = await inheritedInstructions("codex", f.repo, execution);
    expect(text).toContain("ORIGIN_RULE");
    expect(text).not.toContain("CLAUDE_ONLY");
    expect(text).toContain(f.repo);
    const cursor = await inheritedInstructions("cursor", f.repo, execution);
    expect(cursor).toContain("ORIGIN_RULE");
    expect(cursor).not.toContain("CLAUDE_ONLY");
    expect(cursor).not.toContain("GEMINI_ONLY");
    await writeFile(join(execution, "AGENTS.md"), "ORIGIN_RULE");
    expect(
      await inheritedInstructions("codex", f.repo, execution),
    ).not.toContain("ORIGIN_RULE");
  } finally {
    await f.cleanup();
  }
});
test("Codex origin settings remain per-session leaf overrides, preserving sibling MCP configuration", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.repo, ".codex"));
    await writeFile(
      join(f.repo, ".codex/config.toml"),
      '[mcp_servers.project]\ncommand="native-server"\n[features]\nmulti_agent=true\n',
    );
    const config = await codexOriginOverrides(
      f.repo,
      join(f.directory, "tree"),
    );
    expect(config["mcp_servers.project.command"]).toBe("native-server");
    expect(config["features.multi_agent"]).toBe(true);
    expect(config["mcp_servers"]).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});
