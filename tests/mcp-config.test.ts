import { test, expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { loadMcpSources } from "../src/adapters/workspace/mcp";
test("MCP configs reuse IDE/native JSONC with workspace variables and do not rewrite source files", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.directory, "mcp.json");
    const raw =
      '{// IDE file\n"servers":{"local":{"command":"node","args":["${workspaceFolder}/server.js"]},"remote":{"type":"http","url":"https://example.com/mcp"}},}';
    await writeFile(path, raw);
    const result = await loadMcpSources(
      [path],
      await loadWorkspace(sandbox.repo),
      sandbox.repo,
    );
    expect(result.local?.args).toEqual([join(sandbox.repo, "server.js")]);
    expect(result.remote?.type).toBe("http");
    expect(await Bun.file(path).text()).toBe(raw);
  } finally {
    await sandbox.cleanup();
  }
});
test("unavailable IDE inputs and reserved MCP names fail explicitly", async () => {
  const sandbox = await fixture();
  try {
    const path = join(sandbox.directory, "mcp.json");
    const workspace = await loadWorkspace(sandbox.repo);
    await writeFile(
      path,
      JSON.stringify({
        servers: { tool: { command: "node", args: ["${input:token}"] } },
      }),
    );
    await expect(loadMcpSources([path], workspace, sandbox.repo)).rejects.toThrow(
      "Variável de IDE",
    );
    await writeFile(
      path,
      JSON.stringify({ servers: { codebun: { command: "node" } } }),
    );
    await expect(loadMcpSources([path], workspace, sandbox.repo)).rejects.toThrow(
      "reservado",
    );
  } finally {
    await sandbox.cleanup();
  }
});
