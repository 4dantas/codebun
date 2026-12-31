import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CursorAdapter } from "../src/adapters/engines/cursor";
import { connectionManifest } from "../src/adapters/engines/manifest";
import { parseCursorModels } from "../src/adapters/engines/cursor-models";
import { cursorUsage } from "../src/adapters/engines/usage";
import { AuthenticationRequiredError } from "../src/application/authentication";
import type {
  EngineEvent,
  NativeSession,
  SessionOptions,
} from "../src/domain/types";
import { AgentConnections } from "../src/application/agent-connections";
import { Rtk } from "../src/adapters/rtk";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture as repository } from "./helpers";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
async function fixture(scenario = "normal") {
  const directory = await mkdtemp(join(tmpdir(), "codebun-cursor-"));
  const executable = join(directory, "cursor-stand-in");
  const log = join(directory, "calls.jsonl");
  await writeFile(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve(import.meta.dir, "fixtures/cursor-acp.ts"))} ${quote(log)} ${quote(scenario)} "$@"\n`,
  );
  await chmod(executable, 0o755);
  const adapter = new CursorAdapter(executable);
  const events: EngineEvent[] = [];
  return {
    directory,
    executable,
    adapter,
    events,
    options: (extra: Partial<SessionOptions> = {}): SessionOptions => ({
      actorId: "cursor-test",
      cwd: directory,
      originCwd: directory,
      roots: [directory],
      mode: "code",
      instructions: "Fixture instructions",
      ...extra,
    }),
    sink: {
      emit: (event: EngineEvent) => events.push(event),
      ask: async () => ({ allow: false }),
    },
    records: async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

test("Cursor ACP authenticates, passes MCP servers, streams activity and ends the turn", async () => {
  const sandbox = await fixture();
  let session: NativeSession | undefined;
  try {
    session = await sandbox.adapter.open(
      sandbox.options({
        model: "cursor-focused",
        resume: "old-session",
        bridge: {
          command: "/fixture/bun",
          args: ["codebun", "mcp-bridge"],
          env: { CODEBUN_CONTROL: "fixture-bridge" },
        },
        mcp: {
          local: {
            type: "stdio",
            command: "/fixture/mcp",
            args: ["serve"],
            env: { FIXTURE: "1" },
          },
        },
      }),
      sandbox.sink,
    );
    expect(session.engine).toBe("cursor");
    expect(session.capabilities).toMatchObject({
      resume: false,
      multiRoot: false,
      mcp: true,
      plan: false,
      selectedModel: "cursor-focused",
      models: ["cursor-default", "cursor-focused"],
    });
    expect(session.readUsage).toBeUndefined();
    expect(await session.turn("Go")).toEqual({
      text: "CURSOR_OK",
      status: "completed",
    });
    expect(sandbox.events.filter((event) => event.type === "text")).toEqual([
      { type: "text", text: "CURSOR_" },
      { type: "text", text: "OK" },
    ]);
    expect(sandbox.events).toContainEqual(
      expect.objectContaining({
        type: "tool",
        id: "read-source",
        kind: "read",
        target: "src/example.ts",
      }),
    );
    expect(sandbox.events).toContainEqual(
      expect.objectContaining({
        type: "tool",
        id: "read-source",
        title: "",
        state: "completed",
      }),
    );
    const records = await sandbox.records();
    expect(records[0].args).toEqual(["--model", "cursor-focused", "acp"]);
    expect(records.some((row) => row.args?.includes("--list-models"))).toBe(
      false,
    );
    const requests = records.flatMap((row) =>
      row.message?.method ? [row.message] : [],
    );
    expect(requests.slice(0, 3).map((row) => row.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
    ]);
    expect(requests[1].params).toEqual({ methodId: "cursor_login" });
    expect(requests[2].params).toEqual({
      cwd: sandbox.directory,
      mcpServers: [
        {
          name: "codebun",
          command: "/fixture/bun",
          args: ["codebun", "mcp-bridge"],
          env: [{ name: "CODEBUN_CONTROL", value: "fixture-bridge" }],
        },
        {
          name: "local",
          command: "/fixture/mcp",
          args: ["serve"],
          env: [{ name: "FIXTURE", value: "1" }],
        },
      ],
    });
    expect(
      requests.some(
        (row) =>
          row.method === "session/load" || row.method === "session/set_model",
      ),
    ).toBe(false);
    expect(
      requests.find((row) => row.method === "session/prompt").params.prompt,
    ).toEqual([{ type: "text", text: "Fixture instructions\n\nGo" }]);
    await session.turn("Again");
    expect(
      (await sandbox.records())
        .filter((row) => row.message?.method === "session/prompt")
        .at(-1).message.params.prompt,
    ).toEqual([{ type: "text", text: "Again" }]);
  } finally {
    await session?.close();
    await sandbox.cleanup();
  }
});

test("Cursor resumes only when initialize advertises loadSession", async () => {
  const harness = await fixture("resume");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapter.open(
      harness.options({ resume: "existing-session" }),
      harness.sink,
    );
    expect(session.id).toBe("existing-session");
    expect(session.capabilities.resume).toBe(true);
    expect(
      (await harness.records()).find((row) => row.message?.method === "session/load")
        .message.params.sessionId,
    ).toBe("existing-session");
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Cursor reads legacy model modes with CLI names and preserves the selected model", async () => {
  const harness = await fixture("model-modes");
  let session: NativeSession | undefined;
  try {
    for (const model of [undefined, "cursor-focused", "auto"]) {
      session = await harness.adapter.open(harness.options({ model }), harness.sink);
      expect(session.capabilities.selectedModel).toBe(model || "auto");
      expect(session.capabilities.plan).toBe(false);
      expect(session.capabilities.models).toEqual([
        "auto",
        "cursor-focused",
        "cursor-long-thinking-high",
      ]);
      expect(session.capabilities.modelOptions).toEqual([
        expect.objectContaining({
          id: "auto",
          name: "Auto",
          isDefault: !model || model === "auto",
          efforts: [],
        }),
        expect.objectContaining({
          id: "cursor-focused",
          name: "Cursor Focused",
          description: "Focused edits",
          isDefault: model === "cursor-focused",
          efforts: [],
        }),
        expect.objectContaining({
          id: "cursor-long-thinking-high",
          name: "Cursor Long Thinking (Preview) with extra context",
          efforts: [],
        }),
      ]);
      await session.close();
      session = undefined;
    }
    const records = await harness.records();
    expect(
      records.some((row) => row.message?.method === "session/prompt"),
    ).toBe(false);
    expect(
      records.some((row) => row.message?.method === "session/set_mode"),
    ).toBe(false);
    expect(records.some((row) => row.args?.includes("--list-models"))).toBe(
      true,
    );
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Cursor keeps the ACP catalogue when CLI model details are unavailable", async () => {
  const harness = await fixture("model-modes-no-cli");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapter.open(harness.options(), harness.sink);
    expect(session.capabilities.models).toEqual([
      "auto",
      "cursor-focused",
      "cursor-long-thinking-high",
    ]);
    expect(session.capabilities.selectedModel).toBe("auto");
    expect(session.capabilities.modelOptions?.[1]).toMatchObject({
      name: "cursor-focused",
      description: "Focused edits",
      efforts: [],
    });
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Cursor falls back to its CLI catalogue when ACP announces no models", async () => {
  const harness = await fixture("empty-models");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapter.open(
      harness.options({ model: "cursor-focused" }),
      harness.sink,
    );
    expect(session.capabilities.selectedModel).toBe("cursor-focused");
    expect(session.capabilities.modelOptions?.[1]).toMatchObject({
      id: "cursor-focused",
      name: "Cursor Focused",
      isDefault: true,
    });
    expect(session.capabilities.models).toHaveLength(3);
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Cursor CLI labels retain model details and distinguish current from default", () => {
  expect(
    parseCursorModels(
      [
        "\u001b[2K\u001b[GAvailable models",
        "auto - Auto (default)",
        "cursor-focused - \u001b[1mCursor Focused (Preview)\u001b[0m (current)",
        "cursor-focused - duplicate",
        "",
        "Tip: use --model <id> to switch.",
      ].join("\n"),
    ),
  ).toEqual({
    selectedModel: "cursor-focused",
    models: [
      { id: "auto", name: "Auto", efforts: [], isDefault: true },
      {
        id: "cursor-focused",
        name: "Cursor Focused (Preview)",
        efforts: [],
        isDefault: false,
      },
    ],
  });
  expect(parseCursorModels("auto - Auto (default)").selectedModel).toBe("auto");
  expect(parseCursorModels("Unable to load models").models).toEqual([]);
});

test("Cursor legacy catalogue reaches the coordinator with names and selection intact", async () => {
  const harness = await fixture("model-modes");
  const repo = await repository();
  const store = new Store(join(repo.directory, "state/db"));
  const rtk = new Rtk(store, {
    executable: null,
    home: join(repo.directory, "home"),
  });
  const core = createCoordinator(
    store, await loadWorkspace(repo.repo), { ...fakeAdapters(), cursor: harness.adapter },
    { sessionTools: [rtk] },
  );
  try {
    await core.switch("cursor");
    expect(await core.modelOptions()).toHaveLength(3);
    expect(core.selectedModel()).toMatchObject({ id: "auto", name: "Auto" });
    await core.configure({ model: "cursor-focused" });
    expect(core.conversation.model).toBe("cursor-focused");
    expect(core.selectedModel()).toMatchObject({
      id: "cursor-focused",
      name: "Cursor Focused",
      description: "Focused edits",
    });
    expect(core.cachedModels("cursor")).toHaveLength(3);
    await core.configure({ mode: "plan" });
    expect(core.conversation.mode).toBe("plan");
    expect(await core.send("Analyze without editing")).toBe(false);
    expect(core.notice).toMatch(/plan/i);
    expect(
      (await harness.records()).some(
        (row) => row.message?.method === "session/prompt",
      ),
    ).toBe(false);
  } finally {
    await core.shutdown();
    await repo.cleanup();
    await harness.cleanup();
  }
});

test("Cursor surfaces authentication required during open and prompt", async () => {
  for (const scenario of ["auth", "prompt-auth"]) {
    const harness = await fixture(scenario);
    let session: NativeSession | undefined;
    try {
      const attempt = async () => {
        session = await harness.adapter.open(harness.options(), harness.sink);
        return session.turn("Go");
      };
      const error = await attempt().catch((error) => error);
      expect(error).toBeInstanceOf(AuthenticationRequiredError);
      expect(error.engine).toBe("cursor");
      expect(error.message).toContain("/login cursor");
    } finally {
      await session?.close();
      await harness.cleanup();
    }
  }
});

test("Cursor probe uses only the injected executable and distinguishes signed out, signed in and unknown", async () => {
  for (const [scenario, authenticated] of [
    ["normal", false],
    ["signed-in", true],
    ["status-unknown", undefined],
  ] as const) {
    const harness = await fixture(scenario);
    try {
      expect(await harness.adapter.probe()).toMatchObject({
        engine: "cursor",
        executable: harness.executable,
        available: true,
        version: "2026.01.23 (offline fixture)",
        authenticated,
      });
      expect((await harness.records()).map((row) => row.args)).toEqual([
        ["--version"],
        ["status"],
      ]);
    } finally {
      await harness.cleanup();
    }
  }
  expect(
    await new CursorAdapter("/no-such-cursor-stand-in").probe(),
  ).toMatchObject({ engine: "cursor", available: false });
});

test("Cursor status timeout kills a stand-in that ignores SIGTERM", async () => {
  const harness = await fixture("status-hang");
  try {
    const result = await harness.adapter.probe();
    expect(result.authenticated).toBeUndefined();
    const pid = (await harness.records()).find(
      (row) => row.args?.[0] === "status",
    ).pid;
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await harness.cleanup();
  }
}, 12000);

test("Cursor supports cancellation and only advertises the server's Plan mode", async () => {
  const harness = await fixture("plan");
  let session: NativeSession | undefined;
  try {
    session = await harness.adapter.open(harness.options({ mode: "plan" }), harness.sink);
    expect(session.capabilities.plan).toBe(true);
    expect(
      (await harness.records()).find(
        (row) => row.message?.method === "session/set_mode",
      ).message.params.modeId,
    ).toBe("plan");
    const turn = session.turn("WAIT_FOR_CANCEL");
    await session.interrupt();
    expect(await turn).toEqual({ text: "", status: "cancelled" });
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Cursor uses advertised config options for effort and forwards HTTP MCP only when supported", async () => {
  const configured = await fixture("config");
  let session: NativeSession | undefined;
  try {
    session = await configured.adapter.open(
      configured.options({ model: "cursor-focused", effort: "high" }),
      configured.sink,
    );
    expect(session.capabilities).toMatchObject({
      selectedModel: "cursor-focused",
      effort: "high",
    });
    expect(
      (await configured.records()).find(
        (row) => row.message?.method === "session/set_config_option",
      ).message.params,
    ).toEqual({
      sessionId: "cursor-session",
      configId: "reasoning_effort",
      value: "high",
    });
  } finally {
    await session?.close();
    await configured.cleanup();
  }

  for (const scenario of ["normal", "http"]) {
    const harness = await fixture(scenario);
    session = undefined;
    try {
      const open = harness.adapter.open(
        harness.options({
          mcp: {
            remote: {
              type: "http",
              url: "https://mcp.example.test",
              headers: { "X-Fixture": "yes" },
            },
          },
        }),
        harness.sink,
      );
      if (scenario === "normal") await expect(open).rejects.toThrow("MCP HTTP");
      else {
        session = await open;
        expect(
          (await harness.records()).find(
            (row) => row.message?.method === "session/new",
          ).message.params.mcpServers,
        ).toEqual([
          {
            type: "http",
            name: "remote",
            url: "https://mcp.example.test",
            headers: [{ name: "X-Fixture", value: "yes" }],
          },
        ]);
      }
    } finally {
      await session?.close();
      await harness.cleanup();
    }
  }
});

test("Cursor refuses unannounced Plan mode and effort before prompting", async () => {
  for (const extra of [{ mode: "plan" as const }, { effort: "high" }]) {
    const sandbox = await fixture();
    try {
      await expect(sandbox.adapter.open(sandbox.options(extra), sandbox.sink)).rejects.toThrow();
      expect(
        (await sandbox.records()).some(
          (row) => row.message?.method === "session/prompt",
        ),
      ).toBe(false);
    } finally {
      await sandbox.cleanup();
    }
  }
});

test("Cursor ACP tool calls become persisted conversation activity", async () => {
  const sandbox = await fixture();
  const repo = await repository();
  const store = new Store(join(repo.directory, "state/db"));
  const rtk = new Rtk(store, {
    executable: null,
    home: join(repo.directory, "home"),
  });
  const core = createCoordinator(
    store, await loadWorkspace(repo.repo), { ...fakeAdapters(), cursor: sandbox.adapter },
    { sessionTools: [rtk] },
  );
  try {
    await core.switch("cursor");
    expect(await core.send("Go")).toBe(true);
    expect(
      core
        .messages()
        .find((row) => row.role === "activity" && row.engine === "cursor")
        ?.text,
    ).toContain("src/example.ts");
    expect(core.messages().find((row) => row.role === "assistant")?.text).toBe(
      "CURSOR_OK",
    );
  } finally {
    await core.shutdown();
    await repo.cleanup();
    await sandbox.cleanup();
  }
});

test("Cursor starts disconnected with no preference and opens only after connecting", async () => {
  const checkoutRepo = await repository();
  const store = new Store(join(checkoutRepo.directory, "state/db"));
  const native = fakeAdapters();
  const plugins = new AgentConnections(store, native, connectionManifest);
  const options: SessionOptions = {
    actorId: "plugin-test",
    cwd: checkoutRepo.repo,
    originCwd: checkoutRepo.repo,
    roots: [checkoutRepo.repo],
    mode: "code",
    instructions: "Fixture",
  };
  const sink = { emit() {}, ask: async () => ({ allow: false }) };
  try {
    expect(store.preference("engine-connected:cursor")).toBeUndefined();
    expect(plugins.connected("cursor")).toBe(false);
    expect(
      (await plugins.status()).find((row) => row.id === "cursor")?.connected,
    ).toBe(false);
    await expect(plugins.adapters.cursor.open(options, sink)).rejects.toThrow(
      "Cursor",
    );
    expect(native.cursor.sessions).toHaveLength(0);
    plugins.setConnected("cursor", true);
    const session = await plugins.adapters.cursor.open(options, sink);
    expect(session.engine).toBe("cursor");
    await session.close();
  } finally {
    store.close();
    await checkoutRepo.cleanup();
  }
});

test("Cursor ACP asks real questions, lists MCP and subagents, steers and sends roots only for several", async () => {
  const sandbox = await fixture();
  const script = join(sandbox.directory, "inline-acp.ts");
  await writeFile(
    script,
    `import { createInterface } from "node:readline";
const send = (d: unknown) => process.stdout.write(JSON.stringify(d) + "\\n");
let prompt: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { agentCapabilities: { steer: true, agents: [{ name: "reviewer" }] } } });
  else if (m.method === "authenticate") send({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s", modes: { availableModes: [{ id: "agent", name: "Agent" }] }, ...(m.params.roots ? { configOptions: [] } : {}), models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "auto" }] } } });
  else if (m.method === "session/set_mode") {
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] } } });
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
  else if (m.method === "session/steer") send({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    prompt = m.id;
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "subagent_update", id: "a1", name: "reviewer", status: "running" } } });
    send({ jsonrpc: "2.0", id: "q", method: "session/request_permission", params: { title: "Pick", toolCall: { rawInput: { command: "bun test", cwd: "/workspace", unrelated: "hidden" } }, scope: "project", questions: [{ question: "Which?", options: ["Yes"] }], options: [{ optionId: "o1", name: "Yes", kind: "allow_once" }, { optionId: "o2", name: "No", kind: "reject_once" }] } });
  } else if (m.id === "q") {
    send({ jsonrpc: "2.0", id: prompt, result: { stopReason: m.result.outcome.outcome === "selected" ? "end_turn" : "cancelled" } });
  }
}
`,
  );
  const asked: unknown[] = [];
  const sink = {
    emit: (event: EngineEvent) => sandbox.events.push(event),
    ask: async (permission: unknown) => {
      asked.push(permission);
      return { allow: true, text: "Yes" };
    },
  };
  const script2 = join(sandbox.directory, "run.sh");
  await writeFile(script2, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`);
  await chmod(script2, 0o755);
  const session = await new CursorAdapter(script2).open(
    sandbox.options({ roots: [sandbox.directory, join(sandbox.directory, "other")], mcp: { m: { type: "stdio", command: "mcp-cmd" } } }),
    sink,
  );
  try {
    expect(session.capabilities.multiRoot).toBe(true);
    expect((await session.inspect!("mcp")).map((r) => r.name)).toEqual(["m"]);
    expect((await session.inspect!("agent")).map((r) => r.name)).toEqual(["reviewer"]);
    expect((await session.inspect!("command")).map((r) => r.name)).toEqual(["compact"]);
    expect(await session.inspect!("skill")).toEqual([]);
    expect(session.steer).toBeFunction();
    expect((await session.turn("go")).status).toBe("completed");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ operation: { command: "bun test", directory: "/workspace", scope: "project" } });
    expect(asked[0]).toMatchObject({ questions: [{ suggestFirstOption: false }] });
    expect(JSON.stringify(asked)).not.toContain("hidden");
    expect(sandbox.events.some((e) => e.type === "subagent" && e.id === "a1")).toBe(true);
  } finally {
    await session.close();
    await sandbox.cleanup();
  }
});

test("Cursor's question tool reaches the person and answers by option id; a plan is never accepted read-only", async () => {
  const sandbox = await fixture();
  const script = join(sandbox.directory, "ask-acp.ts");
  await writeFile(
    script,
    `import { createInterface } from "node:readline";
const send = (d: unknown) => process.stdout.write(JSON.stringify(d) + "\\n");
let prompt: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize" || m.method === "authenticate" || m.method === "session/set_mode") send({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s", modes: { availableModes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }] }, models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "auto" }] } } });
  else if (m.method === "session/prompt") {
    prompt = m.id;
    send({ jsonrpc: "2.0", id: "q", method: "cursor/ask_question", params: { toolCallId: "c1", title: "Need input", questions: [
      { id: "q1", prompt: "Which mode?", options: [{ id: "agent", label: "Agent" }, { id: "plan", label: "Plan" }] },
      { id: "q2", prompt: "Which checks?", allowMultiple: true, options: [{ id: "t", label: "Tests" }, { id: "l", label: "Lint, format" }, { id: "f", label: "format" }, { id: "b", label: "Build" }] },
    ] } });
  } else if (m.id === "q") {
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(m.result ?? m.error) } } } });
    send({ jsonrpc: "2.0", id: "p", method: "cursor/create_plan", params: { toolCallId: "c2", name: "Fix", plan: "# Plan", todos: [] } });
  } else if (m.id === "p") {
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "|" + JSON.stringify(m.result ?? m.error) } } } });
    send({ jsonrpc: "2.0", id: prompt, result: { stopReason: "end_turn" } });
  }
}
`,
  );
  const wrapper = join(sandbox.directory, "ask.sh");
  await writeFile(wrapper, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`);
  await chmod(wrapper, 0o755);
  const run = async (extra: Partial<SessionOptions>, answers: Record<string, string>[]) => {
    const asked: any[] = [];
    sandbox.events.length = 0;
    const session = await new CursorAdapter(wrapper).open(sandbox.options(extra), {
      emit: (event: EngineEvent) => sandbox.events.push(event),
      ask: async (permission) => {
        asked.push(permission);
        const given = answers.shift();
        return given ? { allow: true, answers: given } : { allow: false };
      },
    });
    try {
      return { asked, text: (await session.turn("go")).text };
    } finally {
      await session.close();
    }
  };
  try {
    const code = await run({}, [
      { "Which mode?": "Plan", "Which checks?": "Tests, Lint, format" },
      { "Executar este plano?": "Executar" },
    ]);
    expect(code.asked[0]).toMatchObject({
      id: "cursor:question:c1",
      title: "Need input",
      questions: [
        { question: "Which mode?", options: ["Agent", "Plan"] },
        { question: "Which checks?", options: ["Tests", "Lint, format", "format", "Build"], multiple: true },
      ],
    });
    expect(code.asked[1]).toMatchObject({ id: "cursor:plan:c2", title: "Fix", detail: "# Plan" });
    expect(code.asked[1].questions[0].suggestFirstOption).toBe(false);
    const [answered, plan] = code.text.split("|").map((part) => JSON.parse(part));
    expect(answered).toEqual({
      outcome: {
        outcome: "answered",
        answers: [
          { questionId: "q1", selectedOptionIds: ["plan"] },
          { questionId: "q2", selectedOptionIds: ["t", "l"] },
        ],
      },
    });
    expect(plan).toEqual({ outcome: { outcome: "accepted" } });
    expect(sandbox.events).toContainEqual({ type: "plan", text: "# Plan" });

    const readOnly = await run({ mode: "plan" }, []);
    expect(readOnly.asked).toHaveLength(1);
    const [before, after] = readOnly.text.split("|");
    expect(before).toBe('{"outcome":{"outcome":"cancelled"}}# Plan');
    expect(JSON.parse(after!).outcome.outcome).toBe("rejected");
  } finally {
    await sandbox.cleanup();
  }
});

test("Cursor ACP never approves with a reject option and normalizes subagent states", async () => {
  const sandbox = await fixture();
  const script = join(sandbox.directory, "perm-acp.ts");
  await writeFile(
    script,
    `import { createInterface } from "node:readline";
const send = (d: unknown) => process.stdout.write(JSON.stringify(d) + "\\n");
const options = JSON.parse(process.argv[2]);
let prompt: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize" || m.method === "authenticate") send({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s", models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "auto" }] } } });
  else if (m.method === "session/prompt") {
    prompt = m.id;
    for (const [i, status] of ["done", "error", "canceled", "interrupted", "weird"].entries())
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "subagent_update", id: "a" + i, status } } });
    send({ jsonrpc: "2.0", id: "q", method: "session/request_permission", params: { title: "Pick", questions: process.argv[3] ? undefined : [{ question: "Which?" }], options } });
  } else if (m.id === "q") {
    const o = m.result.outcome;
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: o.outcome + ":" + (o.optionId || "") } } } });
    send({ jsonrpc: "2.0", id: prompt, result: { stopReason: "end_turn" } });
  }
}
`,
  );
  const wrapper = join(sandbox.directory, "perm.sh");
  const asked: any[] = [];
  const run = async (options: unknown[], text = "nonsense", bare = "") => {
    await writeFile(
      wrapper,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${quote(JSON.stringify(options))} ${bare}\n`,
    );
    await chmod(wrapper, 0o755);
    sandbox.events.length = 0;
    const session = await new CursorAdapter(wrapper).open(sandbox.options(), {
      emit: (event: EngineEvent) => sandbox.events.push(event),
      ask: async (permission) => {
        asked.push(permission);
        return { allow: true, text };
      },
    });
    try {
      await session.turn("go");
    } finally {
      await session.close();
    }
    return sandbox.events
      .filter((e) => e.type === "text")
      .map((e) => (e as { text: string }).text)
      .join("");
  };
  try {
    expect(
      await run([
        { optionId: "r", name: "No", kind: "reject_once" },
        { optionId: "a", name: "Always", kind: "allow_always" },
      ]),
    ).toBe("selected:a");
    expect(
      await run([{ optionId: "r", name: "No", kind: "reject_always" }]),
    ).toBe("cancelled:");
    const choices = [
      { optionId: "t", name: "Tabs", kind: "choice" },
      { optionId: "s", name: "Spaces", kind: "choice" },
    ];
    expect(await run(choices, "Spaces", "bare")).toBe("selected:s");
    expect(asked.at(-1).questions).toEqual([
      { question: "Pick", options: ["Tabs", "Spaces"] },
    ]);
    expect(
      sandbox.events
        .filter((e) => e.type === "subagent")
        .map((e) => (e as { state: string }).state),
    ).toEqual(["completed", "failed", "cancelled", "cancelled", "running"]);
  } finally {
    await sandbox.cleanup();
  }
});

test("Cursor usage is the month's spend against the member's or the plan's limit", () => {
  const member = cursorUsage(
    { billingCycleStart: "1795012531608", billingCycleEnd: "1795012531608", displayThreshold: 100 },
    {
      teamMemberSpend: [
        { userId: 7, overallSpendCents: 1, effectivePerUserLimitDollars: 10 },
        { userId: 42, overallSpendCents: 69280, effectivePerUserLimitDollars: 700 },
      ],
      nextCycleStart: "1796083200000",
    },
    42,
  );
  expect(member.status).toBe("available");
  expect(member.windows).toHaveLength(1);
  expect(member.windows[0]).toMatchObject({
    remaining: 7.2,
    limit: 700,
    unit: "US$",
    resetsAt: "2026-12-01T00:00:00.000Z",
  });
  expect(member.windows[0]!.usedPercent).toBeCloseTo(98.97, 2);
  const single = cursorUsage({
    billingCycleEnd: "1796083200000",
    planUsage: { totalSpend: 500, remaining: 1500, limit: 2000 },
  });
  expect(single.windows).toEqual([
    {
      name: expect.any(String),
      usedPercent: 25,
      remaining: 15,
      limit: 20,
      unit: "US$",
      resetsAt: "2026-12-01T00:00:00.000Z",
    },
  ]);
  expect(cursorUsage({}, { teamMemberSpend: [{ userId: 42 }] }, 42)).toMatchObject({
    status: "unavailable",
    windows: [],
  });
  expect(new CursorAdapter("/no-such-cursor-stand-in").readUsage).toBeUndefined();
});

test("Cursor chooses the largest numeric context and maps the standard effort to the model parameter", async () => {
  const harness = await fixture("parameters");
  let session: NativeSession | undefined;
  try {
    const cached = await harness.adapter.seedModels(harness.directory);
    expect(cached[1]?.efforts).toEqual(["low", "xhigh"]);
    session = await harness.adapter.open(harness.options({ effort: "xhigh" }), harness.sink);
    const requests = (await harness.records()).flatMap(row => row.message || []);
    expect(requests.find(row => row.method === "initialize").params.clientCapabilities._meta.parameterizedModelPicker).toBe(true);
    expect(requests.filter(row => row.method === "session/set_config_option").map(row => [row.params.configId, row.params.value]))
      .toEqual([["context", "1m"], ["reasoning", "extra-high"]]);
    expect(session.capabilities.effort).toBe("xhigh");
    expect(session.capabilities.modelOptions?.map(model => model.efforts)).toEqual([["low", "xhigh"], ["low", "xhigh"]]);
  } finally {
    await session?.close();
    await harness.cleanup();
  }
});

test("Cursor distinguishes explicit zero spend from missing spend", () => {
  expect(cursorUsage({ planUsage: { limit: 1000 } }).status).toBe("unavailable");
  expect(cursorUsage({ planUsage: { limit: 1000, totalSpend: 0 } }).windows[0]?.usedPercent).toBe(0);
  expect(cursorUsage({ planUsage: { limit: 1000, remaining: 250 } }).windows[0]?.usedPercent).toBe(75);
  expect(cursorUsage({ planUsage: { limit: 1000, totalSpend: 1250 } }).windows[0]?.usedPercent).toBe(125);
  expect(cursorUsage({ planUsage: { totalPercentUsed: 12.5 } }).windows[0]?.usedPercent).toBe(12.5);
  expect(cursorUsage({}, { teamMemberSpend: [{ userId: 7, effectivePerUserLimitDollars: 20 }] }, 7).status).toBe("unavailable");
});
