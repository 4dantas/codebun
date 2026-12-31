import { taskCommands } from "../desktop/src/host/commands/host-chat-commands";
import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect } from "bun:test";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { claudeSubagents, codexSubagents } from "../src/adapters/engines/subagents";
import { ClaudeSubagentInbox } from "../src/adapters/engines/claude-subagent-inbox";
import { ClaudeAdapter } from "../src/adapters/engines/claude";
import { CodexAdapter } from "../src/adapters/engines/codex";
import { agentName } from "../src/domain/agent-identity";
import { parseStep } from "../src/domain/tool-step";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { t } from "../src/i18n/core";
import type { EngineEvent, NativeSession } from "../src/domain/types";

type Subagent = Extract<EngineEvent, { type: "subagent" }>;
const brief = (events: Subagent[]) =>
  events.map(
    (event) =>
      `${event.id} ${event.state}${event.background ? " bg" : ""}${event.title ? ` "${event.title}"` : ""}${event.detail ? ` (${event.detail})` : ""}`,
  );
const toolUse = (id: string, name: string, input: object, parent?: string) => ({
  type: "assistant",
  parent_tool_use_id: parent ?? null,
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const toolResult = (tool_use_id: string, content: string, is_error = false) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id, content, is_error }] },
});

test("Claude: a foreground subagent runs from its Agent call to its tool result", () => {
  const events: Subagent[] = [];
  const feed = claudeSubagents((event) => events.push(event));
  feed(
    toolUse("a1", "Agent", {
      subagent_type: "Explore",
      description: "Map the adapters",
      prompt: "long prompt",
    }),
  );
  feed(toolUse("r1", "Read", { file_path: "src/a.ts" }, "a1"));
  feed(toolUse("r1", "Read", { file_path: "src/a.ts" }, "a1"));
  feed(toolUse("g1", "Grep", { pattern: "open(" }, "a1"));
  feed(toolUse("r2", "Read", { file_path: "src/b.ts" }));
  feed(toolResult("r2", "contents"));
  feed(toolResult("a1", "Three adapters.\nMore lines."));
  feed(toolUse("r3", "Read", { file_path: "src/c.ts" }, "a1"));
  expect(events[0]!.name).toBe("Explore");
  expect(brief(events)).toEqual([
    'a1 running "Map the adapters"',
    "a1 running (Read src/a.ts)",
    'a1 running (Grep "open(")',
    "a1 completed (Three adapters.)",
  ]);
});

test("Claude: a background subagent ends with its task notification, not its tool result", () => {
  const events: Subagent[] = [];
  const feed = claudeSubagents((event) => events.push(event));
  feed(
    toolUse("b1", "Agent", {
      description: "Run the suite",
      prompt: "p",
      run_in_background: true,
    }),
  );
  feed(toolResult("b1", "Async agent launched successfully."));
  expect(brief(events)).toEqual(['b1 running bg "Run the suite"']);
  feed({
    type: "system",
    subtype: "task_started",
    task_id: "t1",
    tool_use_id: "b1",
    task_type: "local_agent",
    subagent_type: "general-purpose",
    description: "Run the suite",
    is_backgrounded: true,
  });
  feed({ type: "system", subtype: "task_progress", task_id: "t1", last_tool_name: "Bash" });
  feed({ type: "system", subtype: "task_progress", task_id: "t1", last_tool_name: "Bash" });
  feed({ type: "result", subtype: "success" });
  feed({
    type: "system",
    subtype: "task_notification",
    task_id: "t1",
    tool_use_id: "b1",
    status: "failed",
    summary: "2 tests failed",
  });
  expect(brief(events.slice(1))).toEqual([
    'b1 running bg "Run the suite"',
    "b1 running (Bash)",
    "b1 failed (2 tests failed)",
  ]);
});

test("Claude: task messages alone are enough, and only agents count", () => {
  const events: Subagent[] = [];
  const feed = claudeSubagents((event) => events.push(event));
  const started = (task_id: string, extra: object) =>
    feed({ type: "system", subtype: "task_started", task_id, description: task_id, ...extra });
  started("shell", { task_type: "local_bash", is_backgrounded: true });
  started("watcher", { task_type: "local_agent", ambient: true });
  started("fg", { task_type: "local_agent", tool_use_id: "call-fg", is_backgrounded: false });
  started("bg", { task_type: "local_agent", tool_use_id: "call-bg", is_backgrounded: true });
  started("gone", { task_type: "local_agent", tool_use_id: "call-gone", is_backgrounded: true });
  feed({ type: "system", subtype: "task_updated", task_id: "fg", patch: { is_backgrounded: true } });
  feed(toolResult("call-fg", "Moved to the background."));
  feed({ type: "system", subtype: "task_updated", task_id: "bg", patch: { status: "killed" } });
  feed({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "fg", task_type: "local_agent", description: "fg" }],
  });
  expect(brief(events)).toEqual([
    'call-fg running "fg"',
    'call-bg running bg "bg"',
    'call-gone running bg "gone"',
    "call-fg running bg",
    "call-bg cancelled",
    "call-gone completed",
  ]);
});

test("Codex: collab agents are followed through spawn, their own thread, wait and close", () => {
  const events: Subagent[] = [];
  const codex = codexSubagents((event) => events.push(event));
  const collab = (tool: string, extra: object) =>
    codex.item({
      type: "collabAgentToolCall",
      id: `call-${tool}`,
      tool,
      status: "completed",
      senderThreadId: "main",
      receiverThreadIds: [],
      prompt: null,
      agentsStates: {},
      ...extra,
    });
  collab("spawnAgent", { status: "inProgress", prompt: "Review the diff\nCarefully" });
  expect(events).toEqual([]);
  collab("spawnAgent", {
    prompt: "Review the diff\nCarefully",
    receiverThreadIds: ["th-1"],
    agentsStates: { "th-1": { status: "pendingInit", message: null } },
  });
  codex.thread("th-9", "item/started", { item: { type: "commandExecution", command: "ls" } });
  codex.thread("th-1", "item/started", {
    item: { type: "commandExecution", command: "bash -lc 'git diff'" },
  });
  codex.thread("th-1", "item/agentMessage/delta", { delta: "not the principal's text" });
  codex.thread("th-1", "turn/completed", { turn: { status: "completed" } });
  collab("wait", {
    receiverThreadIds: ["th-1"],
    agentsStates: { "th-1": { status: "completed", message: "No issues found." } },
  });
  collab("closeAgent", {
    receiverThreadIds: ["th-1"],
    agentsStates: { "th-1": { status: "shutdown", message: null } },
  });
  collab("spawnAgent", { prompt: "Second", receiverThreadIds: ["th-2"] });
  collab("closeAgent", { receiverThreadIds: ["th-2"] });
  expect(brief(events)).toEqual([
    'th-1 running bg "Review the diff"',
    `th-1 running bg (${t("tool.command")} git diff)`,
    "th-1 completed bg",
    "th-1 completed bg (No issues found.)",
    'th-2 running bg "Second"',
    "th-2 cancelled bg",
  ]);
  codex.item({
    type: "subAgentActivity",
    id: "act-1",
    kind: "started",
    agentThreadId: "th-3",
    agentPath: "/root/explorer_1",
  });
  codex.item({ type: "subAgentActivity", id: "act-2", kind: "completed", agentThreadId: "th-3" });
  expect(events.slice(-2).map((event) => [event.id, event.name, event.state])).toEqual([
    ["th-3", "explorer_1", "running"],
    ["th-3", undefined, "completed"],
  ]);
});

async function setup() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, workspace, adapters);
  return { ...sandbox, adapters, core };
}
const subagent = (id: string, extra: Partial<Subagent> = {}): Subagent => ({
  type: "subagent",
  id,
  title: `Agent ${id}`,
  state: "running",
  ...extra,
});

test("the coordinator keeps native subagents per actor and settles them with the turn", async () => {
  const harness = await setup();
  try {
    await harness.core.switch("claude");
    harness.adapters.claude.hold = true;
    harness.adapters.codex.hold = true;
    const turn = harness.core.send("Work");
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    const principal = harness.adapters.claude.sessions[0]!;
    let changes = 0;
    harness.core.on("change", () => changes++);
    principal.sink.emit(subagent("fg", { name: "Explore" }));
    principal.sink.emit(subagent("bg", { background: true }));
    principal.sink.emit(subagent("done"));
    principal.sink.emit(subagent("fg", { title: "", detail: "Read src/a.ts" }));
    principal.sink.emit(
      subagent("done", { title: "", state: "completed", detail: "All good." }),
    );
    expect(changes).toBeGreaterThanOrEqual(5);
    expect(
      harness.core.nativeAgents.map((a) => [a.id, a.name, a.title, a.state, a.detail]),
    ).toEqual([
      ["fg", "Explore", "Agent fg", "running", "Read src/a.ts"],
      ["bg", agentName({ id: "bg" }), "Agent bg", "running", undefined],
      ["done", agentName({ id: "done" }), "Agent done", "completed", "All good."],
    ]);
    expect(harness.core.nativeAgents.every((a) => a.actorId === harness.core.main.id)).toBe(true);
    expect(harness.core.nativeAgents[0]!.engine).toBe("claude");
    expect(harness.core.nativeAgents[0]!.startedAt).toBeLessThanOrEqual(
      harness.core.nativeAgents[0]!.updatedAt,
    );
    principal.sink.emit(subagent("bg", { name: "  Lia   Lima ", title: "" }));
    principal.sink.emit(subagent("bg", { name: "\n", title: "", detail: "Still working" }));
    expect(harness.core.nativeAgents.find((agent) => agent.id === "bg")!.name).toBe("Lia");
    const namedEvents = harness.core.store.db.query("SELECT payload_json AS data FROM events WHERE kind='subagent' AND actor_id=?").all(harness.core.main.id) as { data: string }[];
    expect(namedEvents.map((event) => JSON.parse(event.data)).some((event) => event.id === "bg" && event.name === "Lia")).toBe(true);
    const task = await harness.core.spawn(harness.core.main.id, { engine: "codex", prompt: "Review" });
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    harness.adapters.codex.sessions[0]!.sink.emit(subagent("th-1", { background: true }));
    expect(harness.core.nativeAgents.at(-1)).toMatchObject({
      id: "th-1",
      actorId: task.id,
      engine: "codex",
    });
    expect(harness.core.tasks).toHaveLength(1);
    await harness.core.interruptTask(task.id);
    expect(harness.core.nativeAgents.at(-1)!.state).toBe("cancelled");
    await harness.core.stopMain();
    await turn;
    const state = (id: string) => harness.core.nativeAgents.find((a) => a.id === id)!.state;
    expect([state("fg"), state("bg"), state("done")]).toEqual([
      "cancelled",
      "running",
      "completed",
    ]);
    principal.sink.emit(subagent("bg", { title: "", state: "completed" }));
    expect(state("bg")).toBe("completed");
    principal.sink.emit(subagent("late", { background: true }));
    await harness.core.switch("antigravity");
    expect(state("late")).toBe("cancelled");
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("the coordinator keeps each actor's latest tool step and drops it when the actor settles", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    harness.adapters.claude.hold = true;
    const turn = harness.core.send("Work");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const principal = harness.adapters.codex.sessions[0]!;
    const tool = (id: string, extra: object) =>
      ({ type: "tool", id, title: "", state: "running", ...extra }) as EngineEvent;
    principal.sink.emit(tool("t1", { title: "Read", kind: "read", target: "src/a.ts" }));
    principal.sink.emit(tool("t2", { title: "Bash", kind: "run", target: "bun test" }));
    principal.sink.emit(tool("t2", { state: "completed", detail: "42 pass\n0 fail" }));
    const now = harness.core.activity.get(harness.core.main.id)!;
    expect(now).toMatchObject({ title: "Bash", kind: "run", target: "bun test", state: "completed" });
    expect(now.detail).toBeUndefined();
    expect(now.at).toBeGreaterThan(Date.now() - 5000);
    principal.sink.emit(tool("t3", { title: "Bash", state: "failed", detail: "a\nexit 1" }));
    expect(harness.core.activity.get(harness.core.main.id)!.detail).toBe("exit 1");

    const task = await harness.core.spawn(harness.core.main.id, { engine: "claude", prompt: "Review" });
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    const delegate = harness.adapters.claude.sessions[0]!;
    delegate.sink.emit(tool("t1", { title: "Grep", kind: "search", target: "totals" }));
    expect(harness.core.activity.get(task.id)).toMatchObject({ kind: "search", target: "totals" });
    expect([...harness.core.activity.keys()]).toEqual([harness.core.main.id, task.id]);

    await harness.core.interruptTask(task.id);
    expect(harness.core.activity.has(task.id)).toBe(false);
    const delegateRow = harness.core.store.messages(harness.core.conversation.id, 10, { actorId: task.id })
      .find(({ role }) => role === "activity")!;
    expect(parseStep(delegateRow.text)).toEqual({ title: "Grep", kind: "search", target: "totals", state: "cancelled" });
    const principalRow = harness.core.messages().find(({ role }) => role === "activity")!;
    expect(parseStep(principalRow.text).state).toBe("running");
    await harness.core.stopMain();
    await turn;
    expect(harness.core.activity.size).toBe(0);
    principal.sink.emit(tool("t4", { title: "Read", kind: "read", target: "src/b.ts" }));
    expect(harness.core.activity.size).toBe(0);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("the coordinator preserves a generated image in the transcript", async () => {
  const harness = await setup();
  try {
    await harness.core.switch("codex");
    harness.adapters.codex.hold = true;
    const turn = harness.core.send("Generate an image");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const principal = harness.adapters.codex.sessions[0]!;
    principal.sink.emit({ type: "text", text: "Before" });
    principal.sink.emit({ type: "image", path: "/tmp/cover #1.png" });
    principal.sink.emit({ type: "text", text: "After" });
    await harness.core.stopMain();
    await turn;
    const assistantRows = harness.core.messages().filter((message) => message.role === "assistant");
    expect(assistantRows.map((message) => message.text)).toEqual([
      "Before",
      `![${t("tool.image")}](<file:///tmp/cover%20%231.png>)`,
      "After",
    ]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("finished native subagents are bounded; running ones are never dropped", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = true;
    const turn = harness.core.send("Work");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const { sink } = harness.adapters.codex.sessions[0]!;
    sink.emit(subagent("keeper", { background: true }));
    for (let index = 0; index < 60; index++)
      sink.emit(subagent(`n${index}`, { state: "completed" }));
    expect(harness.core.nativeAgents).toHaveLength(51);
    expect(harness.core.nativeAgents[0]!.id).toBe("keeper");
    expect(harness.core.nativeAgents[1]!.id).toBe("n10");
    await harness.core.stopMain();
    await turn;
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("Claude SDK: subagents reach the sink and AskUserQuestion is offered and answered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-claude-native-"));
  const oldKey = process.env.ANTHROPIC_API_KEY;
  let session: NativeSession | undefined;
  try {
    const launcher = join(dir, "claude");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/claude-native.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    delete process.env.ANTHROPIC_API_KEY;
    const events: EngineEvent[] = [];
    const permissions: any[] = [];
    let delivered: Promise<void> | undefined;
    session = await new ClaudeAdapter(launcher).open(
      {
        actorId: "native",
        cwd: dir,
        originCwd: dir,
        roots: [dir],
        mode: "code",
        instructions: "Fixture",
      },
      {
        emit: (event) => events.push(event),
        ask: async (permission) => {
          permissions.push(permission);
          delivered = session?.subagentMessenger?.("agent-bg")?.("Check the API");
          return {
            allow: true,
            answers: { "Which runner?": "bun" },
            notes: { "Which runner?": "Run in watch mode" },
          };
        },
      },
    );
    const result = await session.turn("Go");
    expect(result.text).toBe("NATIVE_OK");
    expect(delivered).toBeDefined();
    await delivered;
    expect(permissions).toHaveLength(1);
    expect(permissions[0]).toMatchObject({
      id: "claude:question-tool",
      questions: [{
        question: "Which runner?",
        header: "Runner",
        options: ["bun", "vitest"],
        descriptions: ["bun test", "vitest run"],
        previews: [{ kind: "markdown", content: "```\nbun test\n```" }, undefined],
        allowsOtherAnswer: true,
      }],
    });
    const subagents = () =>
      events.filter((event): event is Subagent => event.type === "subagent");
    await until(() => subagents().some((event) => event.id === "agent-bg" && event.state !== "running"));
    expect(brief(subagents())).toEqual([
      'agent-fg running "Map the adapters"',
      'agent-fg running "Map the adapters"',
      "agent-fg running (Read src/adapters/engines/claude.ts)",
      "agent-fg completed (Three adapters.)",
      'agent-bg running bg "Run the test suite"',
      'agent-bg running bg "Run the test suite"',
      "agent-bg running (Bash)",
      "agent-bg running",
      "agent-bg completed (42 pass, 0 fail)",
    ]);
    expect(subagents()[0]!.name).toBe("Explore");
    expect(subagents().some((event) => event.reply === "Checking the API.")).toBe(true);
    expect(session.subagentMessenger?.("agent-bg")).toBeUndefined();
    expect(
      events.some((event) => event.type === "tool" && event.id === "agent-fg" && event.kind === "delegate"),
    ).toBe(true);
  } finally {
    await session?.close();
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = oldKey;
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("Codex app-server: an agent's own thread is not the principal's turn, and Codex can ask", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-codex-native-"));
  let session: NativeSession | undefined;
  try {
    const launcher = join(dir, "codex");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/codex-native.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const events: EngineEvent[] = [];
    const permissions: any[] = [];
    session = await new CodexAdapter(launcher).open(
      {
        actorId: "native",
        cwd: dir,
        originCwd: dir,
        roots: [dir],
        mode: "code",
        instructions: "Fixture",
      },
      {
        emit: (event) => events.push(event),
        ask: async (permission) => {
          permissions.push(permission);
          return { allow: true, answers: { "Which approach?": "my own way" } };
        },
      },
    );
    const result = await session.turn("Go");
    expect(result).toEqual({ text: "CODEX_OK", status: "completed" });
    expect(permissions).toHaveLength(1);
    expect(permissions[0].questions).toEqual([
      { question: "Which approach?", header: "Approach", options: ["Fast", "Safe"], allowsOtherAnswer: true },
    ]);
    expect(
      brief(events.filter((event): event is Subagent => event.type === "subagent")),
    ).toEqual([
      'th-sub running bg "Review the diff"',
      `th-sub running bg (${t("tool.command")} git diff)`,
      "th-sub completed bg",
      "th-sub completed bg (No issues found.)",
    ]);
    expect(events.filter((event) => event.type === "text").map((event) => (event as any).text)).toEqual([
      "CODEX_OK",
    ]);
    const held = session.turn("hold child");
    await until(() => !!session?.subagentMessenger?.("th-sub"));
    expect(session.subagentMessenger?.("th-main")).toBeUndefined();
    await session.subagentMessenger?.("th-sub")?.("hello");
    expect((await held).text).toBe("CODEX_OK");
    expect(events.some((event) => event.type === "subagent" && event.reply === "Received hello")).toBe(true);
    expect(session.subagentMessenger?.("th-sub")).toBeUndefined();
    await session.turn("Generate an image");
    expect(events.filter((event) => event.type === "image")).toEqual([
      { type: "image", path: "/tmp/cover #1.png" },
    ]);
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("Codex app-server: a cancelled question goes back without answers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-codex-cancel-"));
  let session;
  try {
    const launcher = join(dir, "codex");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/codex-native.ts"))} cancel "$@"\n`,
    );
    await chmod(launcher, 0o755);
    session = await new CodexAdapter(launcher).open(
      { actorId: "native", cwd: dir, originCwd: dir, roots: [dir], mode: "code", instructions: "Fixture" },
      { emit: () => {}, ask: async () => ({ allow: false }) },
    );
    expect(await session.turn("Go")).toEqual({ text: "CODEX_OK", status: "completed" });
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("Codex app-server: steer joins the running turn, and the turn settles once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-codex-steer-"));
  let session;
  try {
    const launcher = join(dir, "codex");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/codex-native.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const events: EngineEvent[] = [];
    session = await new CodexAdapter(launcher).open(
      {
        actorId: "native",
        cwd: dir,
        originCwd: dir,
        roots: [dir],
        mode: "code",
        instructions: "Fixture",
      },
      { emit: (event) => events.push(event), ask: async () => ({ allow: false }) },
    );
    await expect(session.steer!("early")).rejects.toThrow(t("codex.noTurn"));
    const turn = session.turn("hold");
    await until(() => events.some((event) => event.type === "text"));
    await session.steer!("also this");
    expect(await turn).toEqual({ text: "HELD STEERED:also this", status: "completed" });
    await expect(session.steer!("late")).rejects.toThrow(t("codex.noTurn"));
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("the inspector keeps native activity and messages scoped to the conversation, owner and child", async () => {
  const harness = await setup();
  const { core, adapters } = harness;
  try {
    await core.switch("claude");
    adapters.claude.hold = true;
    adapters.codex.hold = true;
    const turn = core.send("Work");
    await until(() => !!adapters.claude.sessions[0]?.wait);
    const parent = adapters.claude.sessions[0]!;
    parent.sink.emit(subagent("same", { detail: "Read file" }));
    const task = await core.spawn(core.main.id, { engine: "codex", prompt: "Review" });
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const delegate = adapters.codex.sessions[0]!;
    const deliveries: string[] = [];
    delegate.session.subagentMessenger = (agentId) => async (text) => {
      deliveries.push(agentId, text);
    };
    delegate.sink.emit(subagent("same", { detail: "Run tests" }));
    const commands = taskCommands({ core } as never);
    const address = { conversationId: core.conversation.id, actorId: task.id, id: "same" };
    const other = { ...address, actorId: core.main.id };
    expect(commands.nativeAgentDetail(other).canMessage).toBe(false);
    expect(commands.nativeAgentDetail(address).canMessage).toBe(true);
    const send = (target: typeof address) => commands.nativeAgentMessage({ ...target, text: "Status?" });
    await expect(send(other)).rejects.toThrow();
    await expect(send({ ...address, conversationId: "wrong" })).rejects.toThrow();
    await send(address);
    delegate.sink.emit(subagent("same", { reply: "Passed", state: "completed" }));
    await expect(send(address)).rejects.toThrow();
    expect(deliveries).toEqual(["same", "Status?"]);
    expect(commands.nativeAgentDetail(address).messages.map(({ role, text }) => [role, text])).toEqual([
      ["system", "Run tests"], ["user", "Status?"], ["assistant", "Passed"],
    ]);
    expect(commands.nativeAgentDetail(other).messages.map((message) => message.text)).toEqual(["Read file"]);
    expect(parent.steered).toEqual([]);
    expect(delegate.steered).toEqual([]);
    await core.interruptTask(task.id);
    await core.stopMain();
    await turn;
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("Claude only passes a user message to the addressed subagent once and rejects undelivered messages", async () => {
  const inbox = new ClaudeSubagentInbox();
  inbox.register("agent", "task");
  const afterTool = (agentId?: string) => inbox.deliver({
    hook_event_name: "PostToolUse",
    session_id: "session",
    transcript_path: "",
    cwd: "/",
    agent_id: agentId,
    tool_input: {},
    tool_name: "Read",
    tool_use_id: "call",
    tool_response: "read",
  }, "call", { signal: new AbortController().signal });
  const send = inbox.messenger("agent")!;
  const first = send("Check the dates");
  expect(await afterTool()).toEqual({});
  expect(await afterTool("other")).toEqual({});
  expect(await afterTool("task")).toMatchObject({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: expect.stringContaining("Check the dates"),
    },
  });
  await first;
  expect(await afterTool("task")).toEqual({});
  const pending = send("Cancelled");
  inbox.close();
  await expect(pending).rejects.toThrow();
  expect(await afterTool("task")).toEqual({});
  expect(inbox.messenger("agent")).toBeUndefined();
});
