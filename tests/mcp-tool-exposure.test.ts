import { expect, test } from "bun:test";
import { listedBridgeTools } from "../src/adapters/mcp/bridge";
import {
  describeToolForSearch,
  searchDeferredTools,
} from "../src/adapters/mcp/tool-exposure";

const listedBytes = (role: string | undefined, engine: string | undefined) =>
  Buffer.byteLength(
    JSON.stringify(listedBridgeTools(role, engine).direct.map(describeToolForSearch)),
  );

test("progressive exposure keeps workflow tools direct and shrinks tools/list for codex, cursor and antigravity", () => {
  const everything = listedBytes(undefined, "claude");
  const sizes = Object.fromEntries(
    [undefined, "btw", "call", "call-task"].flatMap((role) =>
      ["claude", "codex", "cursor", "antigravity"].map((engine) => [
        `${role ?? "main"}/${engine}`,
        listedBytes(role, engine),
      ]),
    ),
  );
  for (const engine of ["codex", "cursor", "antigravity"])
    expect(sizes[`main/${engine}`]).toBeLessThan(everything);
  expect(sizes["call/codex"]).toBe(sizes["call/claude"]);
  const names = listedBridgeTools(undefined, "codex").direct.map((tool) => tool.name);
  expect(names).toEqual(
    expect.arrayContaining(["spawn_agent", "wait_agent", "review_changes", "tool_search", "tool_call"]),
  );
  for (const hidden of ["remember", "recall", "search_history", "get_context", "show_in_panel", "list_skills", "read_skill", "propose_model_profile", "forget"])
    expect(names).not.toContain(hidden);
  expect(listedBridgeTools(undefined, "claude").direct.map((tool) => tool.name)).toContain("remember");
  expect(listedBridgeTools(undefined, "claude").deferred).toHaveLength(0);
});

test("tool_search ranks by name and description, caps results at 10 and includes schemas", () => {
  const { deferred } = listedBridgeTools(undefined, "codex");
  const found = searchDeferredTools(deferred, "memory note");
  expect(found.map((tool) => tool.name)).toContain("remember");
  expect(found[0]).toHaveProperty("inputSchema");
  expect(searchDeferredTools(deferred, "a").length).toBeLessThanOrEqual(10);
  expect(searchDeferredTools(deferred, "zzzznothing")).toEqual([]);
});

test("a codex bridge lists tool_search and tool_call and routes hidden tools through them", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { ControlServer } = await import("../src/adapters/mcp/control");
  const { createCoordinator } = await import("../src/composition/local-coordinator");
  const { Store } = await import("../src/adapters/storage/store");
  const { loadWorkspace } = await import("../src/adapters/workspace/load");
  const { fixture, fakeAdapters } = await import("./helpers");
  const { join, resolve } = await import("node:path");
  const sandbox = await fixture();
  const core = createCoordinator(new Store(join(sandbox.directory, "state/db")), await loadWorkspace(sandbox.repo), fakeAdapters());
  const server = new ControlServer(core, { command: process.execPath, args: [resolve("src/cli.ts")] });
  const client = new Client({ name: "exposure-test", version: "1" });
  try {
    await server.start();
    await client.connect(new StdioClientTransport({ ...core.bridgeFor!(core.main), stderr: "pipe" }));
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("tool_search");
    expect(names).not.toContain("search_history");
    const found: any = await client.callTool({ name: "tool_search", arguments: { query: "search history" } });
    expect(JSON.parse(found.content[0].text).map((tool: any) => tool.name)).toContain("search_history");
    const invalid: any = await client.callTool({ name: "tool_call", arguments: { name: "search_history", arguments: {} } });
    expect(invalid.isError).toBe(true);
    const unknown: any = await client.callTool({ name: "tool_call", arguments: { name: "spawn_agent", arguments: {} } });
    expect(unknown.isError).toBe(true);
    const ok: any = await client.callTool({ name: "tool_call", arguments: { name: "search_history", arguments: { query: "x" } } });
    expect(ok.isError).not.toBe(true);
  } finally {
    await client.close();
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
}, 15000);

test("only phone attendants can discover end_call", () => {
  for (const role of [undefined, "btw", "call", "call-task"]) {
    const { direct, deferred } = listedBridgeTools(role, "codex");
    expect(direct.some((tool) => tool.name === "end_call")).toBe(role === "call" || role === "call-task");
    expect(deferred.some((tool) => tool.name === "end_call")).toBe(false);
  }
});

test("ask_user is listed directly for every engine and hidden from btw and call roles", () => {
  for (const engine of ["claude", "codex", "cursor", "antigravity", "acp:example"])
    expect(listedBridgeTools(undefined, engine).direct.map((tool) => tool.name)).toContain("ask_user");
  for (const role of ["btw", "call", "call-task"])
    expect(listedBridgeTools(role, "claude").direct.map((tool) => tool.name)).not.toContain("ask_user");
});

test("Claude starts the internal bridge first and keeps its configuration when names collide", async () => {
  const { claudeQueryOptions } = await import("../src/adapters/engines/claude-options");
  const bridge = { command: "cb", args: ["mcp-bridge"], env: {} };
  const options = claudeQueryOptions(
    "claude",
    {
      actorId: "principal", cwd: "/tmp", originCwd: "/tmp", roots: [], mode: "goal", instructions: "",
      bridge,
      mcp: {
        slow: { type: "stdio", command: "slow-server" },
        codebun: { type: "stdio", command: "other-server" },
        remote: { type: "http", url: "https://example.com/mcp" },
      },
    },
    undefined,
    { emit() {}, ask: async () => ({ allow: false }) },
  );
  expect(Object.keys(options.mcpServers!)).toEqual(["codebun", "slow", "remote"]);
  expect(options.mcpServers!.codebun).toEqual({ type: "stdio", ...bridge });
});

test("a read-only Claude session may call the CodeBun lookup tools and nothing that acts", async () => {
  const { claudeQueryOptions } = await import("../src/adapters/engines/claude-options");
  const options = claudeQueryOptions(
    "claude",
    { actorId: "btw", cwd: "/tmp", originCwd: "/tmp", roots: [], mode: "plan", instructions: "", readOnly: true, bridge: { command: "cb", args: [], env: {} } },
    undefined,
    { emit() {}, ask: async () => ({ allow: false }) },
  );
  const decide = async (name: string) => (await options.canUseTool!(name, {}, { toolUseID: "1", signal: new AbortController().signal } as any))!;
  expect((await decide("mcp__codebun__get_context")).behavior).toBe("allow");
  expect((await decide("mcp__codebun__spawn_agent")).behavior).toBe("deny");
  expect((await decide("Bash")).behavior).toBe("deny");
});

test("project panel tools are discoverable for desktop principals only", () => {
  const commands = ["list_project_commands", "run_project_command"];
  const containers = ["list_project_containers", "start_project_container"];
  const { deferred } = listedBridgeTools(undefined, "codex", { hasProjectPanel: true });
  for (const [query, tools] of [["project commands", commands], ["containers", containers]] as const)
    expect(searchDeferredTools(deferred, query).map((tool) => tool.name)).toEqual(expect.arrayContaining(tools));
  const direct = listedBridgeTools(undefined, "claude", { hasProjectPanel: true }).direct.map((tool) => tool.name);
  expect(direct).toEqual(expect.arrayContaining([...commands, ...containers]));
  for (const role of [undefined, "call", "btw", "call-task"]) {
    const available = listedBridgeTools(role, "claude", { hasProjectPanel: !!role }).direct.map((tool) => tool.name);
    for (const tool of [...commands, ...containers]) expect(available).not.toContain(tool);
  }
});

test("control_computer is offered only when the session may use the computer", () => {
  const names = (role: string | undefined, hasComputerControl: boolean) =>
    listedBridgeTools(role, "claude", { hasComputerControl }).direct.map((tool) => tool.name);
  expect(names(undefined, true)).toContain("control_computer");
  expect(names(undefined, false)).not.toContain("control_computer");
  for (const role of ["call", "btw", "call-task"]) expect(names(role, true)).not.toContain("control_computer");
  const { deferred } = listedBridgeTools(undefined, "codex", { hasComputerControl: true });
  expect(searchDeferredTools(deferred, "screen mouse keyboard").map((tool) => tool.name)).toContain("control_computer");
  expect(searchDeferredTools(deferred, "Copiloto").map((tool) => tool.name)).toContain("control_computer");
});
