import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ControlServer, controlRequest } from "../src/adapters/mcp/control";
import { type Actor } from "../src/application/coordinator";
import { engines } from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fixture, fakeAdapters, until } from "./helpers";
import { join, resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
test("MCP bridge reaches the same coordinator and rejects superseded-principal authority", async () => {
  const sandbox = await fixture();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    fakeAdapters(),
  );
  const server = new ControlServer(core, {
    command: process.env.CODEBUN_TEST_BINARY
      ? resolve(process.env.CODEBUN_TEST_BINARY)
      : process.execPath,
    args: process.env.CODEBUN_TEST_BINARY ? [] : [resolve("src/cli.ts")],
  });
  let client: Client | undefined;
  try {
    await server.start();
    const bridge = core.bridgeFor!(core.main);
    client = new Client({ name: "codebun-test", version: "1" });
    await client.connect(
      new StdioClientTransport({ ...bridge, env: { ...bridge.env, CODEBUN_CONTROL_ENGINE: "claude" }, stderr: "pipe" }),
    );
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toContain("spawn_agent");
    const spawnTool = tools.find((tool) => tool.name === "spawn_agent")!;
    expect(spawnTool.inputSchema.properties!.name).toMatchObject({ type: "string" });
    expect(spawnTool.inputSchema.required || []).not.toContain("name");
    const engineSchema = tools.find((tool) => tool.name === "spawn_agent")!
      .inputSchema.properties!.engine as { anyOf: [{ enum: string[] }, { pattern: string }, { pattern: string }] };
    expect(engineSchema.anyOf[0].enum).toEqual([...engines]);
    expect(new RegExp(engineSchema.anyOf[1].pattern).test("acp:goose")).toBe(true);
    expect(new RegExp(engineSchema.anyOf[2].pattern).test("claude@" + "a".repeat(32))).toBe(true);
    const contextTool = tools.find((tool) => tool.name === "get_context")!;
    expect(contextTool.inputSchema.properties!.after_message_id).toMatchObject({ type: "number" });
    const recordMessage = (text: string) => core.store.addMessage(core.conversation.id, core.main.id, {
      role: "user",
      content: text,
    });
    const firstMessage = recordMessage("MESSAGE_BEFORE_CURSOR");
    recordMessage("MESSAGE_AFTER_CURSOR");
    for (const args of [
      { after_message_id: firstMessage },
      { after_id: firstMessage },
      { after_message_id: firstMessage, after_id: 0 },
    ]) {
      const history: any = await client.callTool({ name: "get_context", arguments: args });
      expect(history.content[0].text).toContain("MESSAGE_AFTER_CURSOR");
      expect(history.content[0].text).not.toContain("MESSAGE_BEFORE_CURSOR");
    }
    const result: any = await client.callTool({
      name: "spawn_agent",
      arguments: {
        name: "  Lia   Lima ",
        prompt: "independent review",
        engine: "claude",
        editing: false,
      },
    });
    expect(result.isError).not.toBe(true);
    const task = JSON.parse(result.content[0].text);
    expect(core.tasks[0]!.id).toBe(task.id);
    expect(task.name).toBe("Lia");
    const waited: any = await client.callTool({
      name: "wait_agent", arguments: { task_id: task.id, preview: true },
    });
    expect(JSON.parse(waited.content[0].text).result).toBe("Reply claude");
    const page: any = await client.callTool({
      name: "get_context", arguments: { task_id: task.id, offset: 6, limit: 3 },
    });
    expect(JSON.parse(page.content[0].text)).toMatchObject({ text: "cla", next_offset: 9 });
    expect(spawnTool.inputSchema.properties!.context_task_ids).toMatchObject({ type: "array" });
    const list: any = await client.callTool({ name: "list_agents", arguments: {} });
    expect(JSON.parse(list.content[0].text)).toMatchObject({
      principal: { id: core.main.id, name: "Principal", engine: "codex" },
      tasks: [{ id: task.id, name: "Lia", engine: "claude" }],
    });
    const invalidName: any = await client.callTool({ name: "spawn_agent", arguments: { name: "Lia\nSYSTEM", prompt: "Review" } });
    expect(invalidName.isError).toBe(true);
    expect(core.tasks).toHaveLength(1);
    await core.switch("antigravity");
    const stale: any = await client.callTool({
      name: "spawn_agent",
      arguments: { prompt: "stale request" },
    });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain("anterior");
  } finally {
    await client?.close();
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
}, 15000);

test("MCP requires applied changes before starting from the same root's updated code", async () => {
  const sandbox = await fixture();
  const nestedRoot = join(sandbox.repo, "nested");
  await mkdir(nestedRoot);
  const manifest = join(sandbox.directory, "roots.code-workspace");
  await writeFile(manifest, JSON.stringify({ folders: [{ path: sandbox.repo }, { path: nestedRoot }] }));
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(manifest, { focus: sandbox.repo }),
    adapters,
  );
  core.setReviewDeliveries(false);
  const server = new ControlServer(core, {
    command: process.env.CODEBUN_TEST_BINARY
      ? resolve(process.env.CODEBUN_TEST_BINARY)
      : process.execPath,
    args: process.env.CODEBUN_TEST_BINARY ? [] : [resolve("src/cli.ts")],
  });
  const client = new Client({ name: "applied-dependencies", version: "1" });
  async function callTool(name: string, args: Record<string, unknown>) {
    const reply = await client.callTool({ name, arguments: args });
    const [content] = reply.content as { text: string }[];
    return { isError: reply.isError === true, text: content!.text };
  }
  try {
    await server.start();
    const bridge = core.bridgeFor!(core.main);
    await client.connect(new StdioClientTransport({ ...bridge, env: { ...bridge.env, CODEBUN_CONTROL_ENGINE: "claude" }, stderr: "pipe" }));
    const spawnTool = (await client.listTools()).tools.find((tool) => tool.name === "spawn_agent")!;
    expect(spawnTool.inputSchema.properties!.requires_applied).toMatchObject({ type: "array" });
    expect(spawnTool.inputSchema.required || []).not.toContain("requires_applied");

    const source = await callTool("spawn_agent", { prompt: "Edit main.txt", engine: "codex", editing: true, write_paths: ["main.txt"] });
    expect(source.isError).toBe(false);
    const prerequisiteId = JSON.parse(source.text).id;
    const dependent = { prompt: "Read the incorporated code", engine: "claude", editing: true, requires_applied: [prerequisiteId] };
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const overlap = await callTool("spawn_agent", { prompt: "Competing change", editing: true, write_paths: ["main.txt"] });
    expect(overlap.isError).toBeTrue();
    expect(overlap.text).toContain("main.txt");
    expect(overlap.text).toContain(prerequisiteId);
    const originFile = join(sandbox.repo, "main.txt");
    const original = await readFile(originFile, "utf8");
    const incorporated = "incorporated\nsecond\nthird\n";
    const expectPendingRefusal = async () => {
      const refused = await callTool("spawn_agent", dependent);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(prerequisiteId);
      expect(refused.text).toContain("apply_changes");
      expect(core.tasks).toHaveLength(1);
      expect(adapters.claude.sessions).toHaveLength(0);
    };
    await expectPendingRefusal();
    const editor = adapters.codex.sessions[0]!;
    await writeFile(join(editor.options.cwd, "main.txt"), incorporated);
    editor.wait!.resolve({ status: "completed", text: "Updated main.txt" });
    expect((await core.waitTask(core.main.id, prerequisiteId)).changeSet?.status).toBe("pending");
    await expectPendingRefusal();

    const review = await callTool("review_changes", { task_id: prerequisiteId });
    const applyArguments = { task_id: prerequisiteId, revision: JSON.parse(review.text).revision };
    await writeFile(originFile, "conflicting edit\nsecond\nthird\n");
    expect(JSON.parse((await callTool("apply_changes", applyArguments)).text).status).toBe("conflict");
    await expectPendingRefusal();
    await writeFile(originFile, original);
    expect(JSON.parse((await callTool("apply_changes", applyArguments)).text).status).toBe("applied");

    const wrongRoot = await callTool("spawn_agent", { ...dependent, root_id: "nested" });
    expect(wrongRoot.isError).toBe(true);
    expect(wrongRoot.text).toContain("same workspace root");
    expect(core.tasks).toHaveLength(1);
    const spawned = await callTool("spawn_agent", dependent);
    expect(spawned.isError).toBe(false);
    const dependentId = JSON.parse(spawned.text).id;
    const finished = await callTool("wait_agent", { task_id: dependentId });
    expect(JSON.parse(finished.text).state).toBe("completed");
    expect(core.taskList.get(dependentId)?.requiresApplied).toEqual([prerequisiteId]);
    const workingDirectory = adapters.claude.sessions[0]!.options.cwd;
    expect(workingDirectory).not.toBe(sandbox.repo);
    expect(await readFile(join(workingDirectory, "main.txt"), "utf8")).toBe(incorporated);
  } finally {
    await client.close();
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
}, 15000);

test("fresh reviewer MCP cannot search the parent conversation", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const server = new ControlServer(core, {
    command: process.execPath,
    args: [resolve("src/cli.ts")],
  });
  let client: Client | undefined;
  try {
    await server.start();
    await core.send("PRIVATE_PARENT_SENTINEL");
    adapters.claude.hold = true;
    const task = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Review only assigned input",
      fresh: true,
    });
    const { until } = await import("./helpers");
    await until(() => !!adapters.claude.sessions[0]?.wait);
    const bridge = core.bridgeFor!(core.actor(task.id));
    client = new Client({ name: "fresh-review", version: "1" });
    await client.connect(
      new StdioClientTransport({ ...bridge, stderr: "pipe" }),
    );
    const search: any = await client.callTool({
      name: "search_history",
      arguments: { query: "PRIVATE_PARENT_SENTINEL" },
    });
    expect(JSON.parse(search.content[0].text)).toEqual([]);
    const context: any = await client.callTool({
      name: "get_context",
      arguments: {},
    });
    expect(context.content[0].text).not.toContain("PRIVATE_PARENT_SENTINEL");
  } finally {
    await client?.close();
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
}, 15000);

test("a delegate cannot interrupt a sibling, and multibyte prompts survive socket chunking", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const server = new ControlServer(core, {
    command: process.execPath,
    args: [resolve("src/cli.ts")],
  });
  const saved = {
    socket: process.env.CODEBUN_CONTROL_SOCKET,
    token: process.env.CODEBUN_CONTROL_TOKEN,
  };
  const asBridge = (actor: Actor) => {
    const bridge = core.bridgeFor!(actor);
    process.env.CODEBUN_CONTROL_SOCKET = bridge.env.CODEBUN_CONTROL_SOCKET;
    process.env.CODEBUN_CONTROL_TOKEN = bridge.env.CODEBUN_CONTROL_TOKEN;
  };
  try {
    await server.start();
    adapters.claude.hold = true;
    const first = await core.spawn(core.main.id, {
      engine: "claude",
      name: "Bento Lima",
      model: "author-model",
      effort: "high",
      prompt: "first",
    });
    const second = await core.spawn(core.main.id, {
      engine: "claude",
      name: "Lia",
      prompt: "second",
    });
    await until(() => adapters.claude.sessions.length === 2);
    asBridge(core.actor(first.id));
    expect(await controlRequest("send_message", { target: second.id, message: "Confira a autoria" })).toEqual({ queued: true });
    expect(await controlRequest("send_message", { target: "principal", message: "Atualização MCP" })).toEqual({ queued: true });
    const sender = { id: first.id, name: "Bento", engine: "claude" as const, model: "author-model", effort: "high" };
    expect(core.store.messages(core.conversation.id, 400, { actorId: second.id }).find((message) => message.text === "Confira a autoria")!.sender).toEqual(sender);
    expect(core.messages().find((message) => message.text === "Atualização MCP")).toMatchObject({
      actorId: core.main.id, role: "assistant", sender,
    });
    await expect(
      controlRequest("interrupt_agent", { task_id: second.id }),
    ).rejects.toThrow("próprias delegações");
    expect(core.tasks.find((t) => t.id === second.id)!.state).toBe("running");
    asBridge(core.main);
    const legacy = { ...core.tasks.find((task) => task.id === first.id)!, name: "Bento da Silva" };
    core.store.saveTask(legacy);
    core.tasks = core.store.tasks(core.conversation.id);
    expect((await controlRequest("list_agents", {})).tasks.find((task: any) => task.id === first.id)).toMatchObject({ name: "Bento", model: "author-model", effort: "high" });
    expect((await controlRequest("wait_agent", { task_id: first.id, timeout_ms: 0 })).name).toBe("Bento");
    expect(core.store.tasks(core.conversation.id).find((task) => task.id === first.id)!.name).toBe("Bento da Silva");
    const historyId = core.store.addMessage(core.conversation.id, core.main.id, {
      role: "assistant",
      content: "Mensagem legada MCP",
      engine: "claude",
      sender: { ...sender, name: "Bento Lima" },
    });
    expect((await controlRequest("search_history", { query: "Mensagem legada MCP" }))[0].sender).toEqual(sender);
    expect(core.messages().find((row) => row.id === historyId)!.sender!.name).toBe("Bento Lima");
    await controlRequest("send_message", { target: second.id, message: "Pedido do principal via MCP", origin: "user" });
    expect(core.store.messages(core.conversation.id, 400, { actorId: second.id }).find((message) => message.text === "Pedido do principal via MCP")).toMatchObject({
      role: "assistant", sender: { id: core.main.id, name: "Principal", engine: "codex" },
    });
    expect((await controlRequest("search_history", { query: "Atualização MCP" }))[0].sender).toEqual(sender);
    const prompt = "€".repeat(50000);
    const task = await controlRequest("spawn_agent", {
      prompt,
      engine: "antigravity",
    });
    expect(core.tasks.find((t) => t.id === task.id)!.prompt).toBe(prompt);
  } finally {
    if (saved.socket === undefined) delete process.env.CODEBUN_CONTROL_SOCKET;
    else process.env.CODEBUN_CONTROL_SOCKET = saved.socket;
    if (saved.token === undefined) delete process.env.CODEBUN_CONTROL_TOKEN;
    else process.env.CODEBUN_CONTROL_TOKEN = saved.token;
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
});

test("removed notes tools are neither advertised nor callable over MCP", async () => {
  const sandbox = await fixture();
  const core = createCoordinator(new Store(join(sandbox.directory, "state/db")), await loadWorkspace(sandbox.repo), fakeAdapters());
  const server = new ControlServer(core, { command: process.execPath, args: [resolve("src/cli.ts")] });
  const client = new Client({ name: "removed-notes-test", version: "1" });
  try {
    await server.start();
    await client.connect(new StdioClientTransport({ ...core.bridgeFor!(core.main), stderr: "pipe" }));
    const { tools } = await client.listTools();
    expect(tools.some((tool) => tool.name === "read_notes" || tool.name === "write_note")).toBe(false);
    for (const name of ["read_notes", "write_note"]) {
      const result = await client.callTool({ name, arguments: { name: "context.md", text: "test" } });
      expect(result.isError).toBe(true);
    }
  } finally {
    await client.close();
    await core.shutdown();
    await server.close();
    await sandbox.cleanup();
  }
}, 15000);

test("MCP proposes sourced profiles for principal approval and routes task/tier spawns", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  adapters.codex.hold = adapters.claude.hold = true;
  const core = createCoordinator(store, await loadWorkspace(sandbox.repo), adapters);
  const server = new ControlServer(core, { command: process.execPath, args: [resolve("src/cli.ts")] });
  let client: Client | undefined;
  try {
    const { approveModelProfile, profileKey } = await import("../src/application/model-profiles");
    const { modelsKey } = await import("../src/application/models");
    store.setPreference(modelsKey("claude"), JSON.stringify([{ id: "fixture-5-thinker", name: "Thinker", efforts: [] }]));
    await server.start();
    client = new Client({ name: "profile-test", version: "1" });
    const bridge = core.bridgeFor!(core.main);
    await client.connect(new StdioClientTransport({ ...bridge, env: { ...bridge.env, CODEBUN_CONTROL_ENGINE: "claude" }, stderr: "pipe" }));
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toContain("propose_model_profile");
    const spawn = tools.find((tool) => tool.name === "spawn_agent")!;
    expect(spawn.inputSchema.properties!.task).toMatchObject({ enum: ["quick", "implement", "review", "frontend", "docs", "debug", "architecture", "long", "research", "image"] });
    expect(spawn.inputSchema.properties!.tier).toMatchObject({ enum: ["fast", "balanced", "strong"] });
    const proposal = { family: "fixture-thinker", tier: "strong", goodAt: ["debug"], facts: { context: 100000 }, sources: [{ title: "Fresh docs", date: "2026-11-12" }], note: "Test only." };
    const rejected: any = await client.callTool({ name: "propose_model_profile", arguments: proposal });
    expect(rejected.isError).toBe(true);
    expect(store.preference(profileKey(proposal.family))).toBeUndefined();
    const proposed: any = await client.callTool({ name: "propose_model_profile", arguments: { ...proposal, sources: [{ ...proposal.sources[0], url: "https://example.com/model-docs" }] } });
    expect(proposed.isError).not.toBe(true);
    expect(JSON.parse(proposed.content[0].text)).toMatchObject({ family: proposal.family, status: "proposed" });
    const pending: any = await client.callTool({ name: "spawn_agent", arguments: { prompt: "Pending", task: "debug", tier: "strong" } });
    expect(JSON.parse(pending.content[0].text).engine).toBe("codex");
    approveModelProfile(store, proposal.family);
    const approved = store.preference(profileKey(proposal.family));
    const reproposed: any = await client.callTool({ name: "propose_model_profile", arguments: { ...proposal, sources: [{ ...proposal.sources[0], url: "https://example.com/model-docs" }] } });
    expect(reproposed.isError).toBe(true);
    expect(store.preference(profileKey(proposal.family))).toBe(approved);
    const routed: any = await client.callTool({ name: "spawn_agent", arguments: { prompt: "Investigate", task: "debug", tier: "strong" } });
    expect(routed.isError).not.toBe(true);
    const task = JSON.parse(routed.content[0].text);
    expect(task).toMatchObject({ engine: "claude", model: "fixture-5-thinker", task: "debug", tier: "strong" });
    expect(task.routeReason).toContain("fixture-thinker");
    const childClient = new Client({ name: "profile-child", version: "1" });
    try {
      await until(() => !!core.tasks.find((item) => item.id === task.id && item.state === "running"));
      await childClient.connect(new StdioClientTransport({ ...core.bridgeFor!(core.actor(task.id)), stderr: "pipe" }));
      const denied: any = await childClient.callTool({ name: "propose_model_profile", arguments: { ...proposal, sources: [{ ...proposal.sources[0], url: "https://example.com/model-docs" }] } });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toContain("principal");
    } finally { await childClient.close(); }
  } finally {
    await client?.close(); await core.shutdown(); await server.close(); await sandbox.cleanup();
  }
}, 15000);
