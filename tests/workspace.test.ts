import { test, expect } from "bun:test";
import { mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
test("JSONC resolves names/relative paths from the workspace, preserves bytes, deduplicates aliases and retains missing roots", async () => {
  const repositoryFixture = await fixture();
  try {
    await mkdir(join(repositoryFixture.directory, "second folder"));
    await symlink(repositoryFixture.repo, join(repositoryFixture.directory, "alias"));
    const workspaceFile = join(repositoryFixture.directory, "team.code-workspace");
    const workspaceJsonc = `{// comment\n"folders":[{"name":"API","path":"repo"},{"path":"alias"},{"path":"second folder"},{"path":"missing"},],"settings":{"unknown.setting":true},}`;
    await writeFile(workspaceFile, workspaceJsonc);
    const workspace = await loadWorkspace(workspaceFile);
    expect(workspace.folders).toHaveLength(3);
    expect(workspace.folders[0]!.name).toBe("API");
    expect(workspace.folders[0]!.repository).toBe(repositoryFixture.repo);
    expect(workspace.folders[2]!.available).toBe(false);
    expect(await readFile(workspaceFile, "utf8")).toBe(workspaceJsonc);
  } finally {
    await repositoryFixture.cleanup();
  }
});
test("invalid JSONC and remote roots fail with actionable errors", async () => {
  const repositoryFixture = await fixture();
  try {
    const workspaceFile = join(repositoryFixture.directory, "bad.code-workspace");
    await writeFile(workspaceFile, "{ broken }");
    await expect(loadWorkspace(workspaceFile)).rejects.toThrow(".code-workspace inválido");
    await writeFile(
      workspaceFile,
      JSON.stringify({ folders: [{ uri: "vscode-remote://ssh/test" }] }),
    );
    await expect(loadWorkspace(workspaceFile)).rejects.toThrow("remota");
  } finally {
    await repositoryFixture.cleanup();
  }
});
