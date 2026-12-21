import { expect, test } from "bun:test";
import { join } from "node:path";
import type { EngineEvent, Message } from "../src/domain/types";
import { parseStep } from "../src/domain/tool-step";
import { AcpSessionState } from "../src/adapters/engines/acp-state";
import { acpUpdateListener } from "../src/adapters/engines/acp-updates";
import {
  describeAcpTool,
  describeClaudeTool,
  describeCodexItem,
  shellCommand,
} from "../src/adapters/engines/tool-activity";
import { currentActivity, stepLabel, stepStatus } from "../src/presentation/activity";
import {
  composeMessage,
  searchFiles,
  splitReferences,
} from "../src/adapters/workspace/composer-content";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { createCoordinator } from "../src/composition/local-coordinator";
import { ConversationResources } from "../desktop/src/host/sessions/conversation-resources";
import { fakeAdapters, fixture, until } from "./helpers";

test("native tool calls become verb + target steps on every engine", () => {
  expect(shellCommand("bun test\ntrue")).toBe("bun test …");
  expect(shellCommand("bash -lc 'bun test tests/auth'")).toBe(
    "bun test tests/auth",
  );
  expect(shellCommand(["/bin/zsh", "-c", "ls"].join(" "))).toBe(
    "/bin/zsh -c ls",
  );
  expect(describeClaudeTool("Grep", { pattern: "token", path: "src" })).toEqual(
    {
      kind: "search",
      title: "Grep",
      target: '"token" em src',
    },
  );
  expect(
    describeClaudeTool("mcp__codebun__spawn_agent", {
      engine: "codex",
      prompt: "Rodar testes\ncom detalhes",
    }),
  ).toMatchObject({ kind: "delegate", target: "Rodar testes" });
  expect(describeClaudeTool("mcp__github__list_prs", {})).toEqual({
    kind: "other",
    title: "github · List prs",
    server: "github",
  });
  expect(
    describeCodexItem({
      type: "fileChange",
      changes: [{ path: "a.ts" }, { path: "b.ts" }],
    }),
  ).toMatchObject({ kind: "edit", target: "a.ts, b.ts" });
  expect(describeCodexItem({ type: "agentMessage" })).toBeUndefined();
  expect(describeCodexItem({ type: "reasoning" })).toBeUndefined();
  expect(describeAcpTool({ kind: "think", title: "Planejando" })).toEqual({
    kind: "other",
    title: "Planejando",
  });
});

test("step labels switch tense when the step ends and status reflects the engine's words", () => {
  const step = {
    title: "Read",
    kind: "read" as const,
    target: "a.ts",
    state: "inProgress",
  };
  expect(stepStatus("inProgress")).toBe("running");
  expect(stepStatus("succeeded")).toBe("done");
  expect(stepStatus("declined")).toBe("failed");
  expect(stepStatus("canceled")).toBe("cancelled");
  expect(stepStatus("awaiting_native")).toBe("running");
  expect(stepLabel(step)).toBe("Lendo a.ts");
  expect(stepLabel({ ...step, state: "completed" })).toBe("Leu a.ts");
  expect(stepLabel({ title: "github: list_prs", state: "completed" })).toBe(
    "github: list_prs",
  );
});

test("ACP MCP activity preserves the native edit and location", async () => {
  const acpState = new AcpSessionState();
  acpState.mcpServers = [{ name: "team_filesystem" }];
  const events: EngineEvent[] = [];
  const receive = acpUpdateListener("Cursor", {
    emit: (event) => events.push(event),
    ask: async () => ({ allow: false }),
  }, acpState);
  const update = {
    sessionUpdate: "tool_call",
    toolCallId: "edit-helper",
    title: "mcp_team_filesystem_edit_file",
    kind: "edit",
    locations: [{ path: "src/a.ts", line: 8 }],
  };
  receive("session/update", { update });
  expect(events[0]).toMatchObject({
    kind: "edit",
    title: "team_filesystem · Edit file",
    target: "src/a.ts",
    path: "src/a.ts",
    line: 8,
    server: "team_filesystem",
  });
  expect(describeAcpTool({ ...update, title: "mcp__filesystem__edit_file" })).toMatchObject({
    kind: "edit",
    target: "src/a.ts",
    path: "src/a.ts",
    line: 8,
    server: "filesystem",
  });
  expect(describeAcpTool({ title: "mcp__codebun__spawn_agent", kind: "other" }).kind).toBe("other");

  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, await loadWorkspace(sandbox.repo), adapters);
  adapters.codex.hold = true;
  try {
    const sending = core.send("Edit a.ts");
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const session = adapters.codex.sessions[0]!;
    const receiveSessionUpdate = acpUpdateListener("Cursor", session.sink, acpState);
    receiveSessionUpdate("session/update", { update });
    receiveSessionUpdate("session/update", {
      update: { sessionUpdate: "tool_call_update", toolCallId: update.toolCallId, status: "completed" },
    });
    session.wait!.resolve({ text: "Done", status: "completed" });
    await sending;

    const activity = core.messages().find((message) => message.role === "activity")!;
    expect(parseStep(activity.text)).toMatchObject({ path: "src/a.ts", line: 8 });

    const resources = new ConversationResources().read(core, core.conversation.id);
    expect(resources.outputs).toContainEqual({ kind: "file", target: "src/a.ts" });
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("activity JSON keeps bounded terminal diagnostics and closes unfinished tools on cancellation", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, await loadWorkspace(sandbox.repo), adapters);
  adapters.codex.hold = true;
  const sending = core.send("Check failing tools");
  try {
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const session = adapters.codex.sessions[0]!;
    const activity = () => core.messages().filter(({ role }) => role === "activity");
    session.sink.emit({ type: "tool", id: "build", title: "Build", state: "started", detail: "input-to-keep-private" });
    const buildRow = activity()[0]!;
    expect(parseStep(buildRow.text)).toEqual({ title: "Build", state: "started" });

    const detail = JSON.stringify([
      { type: "content", content: { type: "text", text: "Compilation failed\r\n  src/a.ts:8: missing type\r\nAPI_TOKEN=fake-sensitive-value" } },
      { type: "content", content: { type: "text", text: "Authorization: Bearer fake-auth-value\n" + "x".repeat(3000) + "\nexit 1" } },
      { type: "resource", text: "private-resource" },
    ]);
    session.sink.emit({ type: "tool", id: "build", title: "", state: "error", detail });
    const failedRow = activity()[0]!;
    const failure = parseStep(failedRow.text);
    expect(failedRow.id).toBe(buildRow.id);
    expect(failure.durationMs).toBeGreaterThanOrEqual(0);
    expect(failure.detail).toStartWith("Compilation failed\n  src/a.ts:8: missing type\n[redacted]\n[redacted]");
    expect(failure.detail).toEndWith("\nexit 1");
    expect(failure.detail!.length).toBeLessThanOrEqual(2000);
    expect(failedRow.text).not.toMatch(/input-to-keep-private|fake-sensitive-value|fake-auth-value|private-resource/);
    expect(failure).not.toHaveProperty("path");
    expect(failure).not.toHaveProperty("line");

    session.sink.emit({ type: "tool", id: "build", title: "", state: "running" });
    expect(activity()[0]).toEqual(failedRow);
    session.sink.emit({ type: "tool", id: "no-diagnostic", title: "Sparse", state: "running", detail: "{\"command\":\"private-input\"}" });
    session.sink.emit({ type: "tool", id: "no-diagnostic", title: "", state: "declined" });
    session.sink.emit({ type: "tool", id: "no-start", title: "Read", state: "interrupted", detail: "private-output" });
    session.sink.emit({ type: "tool", id: "native-cancel", title: "List", state: "inProgress" });
    session.sink.emit({ type: "tool", id: "native-cancel", title: "", state: "canceled" });
    session.sink.emit({ type: "tool", id: "orphan", title: "Test", state: "running" });
    session.sink.emit({ type: "tool", id: "structured", title: "Lookup", state: "failed", detail: JSON.stringify({
      error: { message: "Lookup failed\nCheck the file name", output: "private-result" },
      input: "private-request",
    }) });
    session.sink.emit({ type: "tool", id: "late-error", title: "Build", state: "in_progress", detail: '{"message":"Missing type"}' });
    session.sink.emit({ type: "tool", id: "late-error", title: "", state: "failed" });
    expect(parseStep(activity().at(-1)!.text).detail).toBe("Missing type");
    await core.stopMain();
    await sending;

    const [, sparseFailure, noStart, nativeCancel, orphan, structuredFailure] = activity().map(({ text }) => parseStep(text));
    expect(sparseFailure).toMatchObject({ state: "declined", durationMs: expect.any(Number) });
    expect(sparseFailure).not.toHaveProperty("detail");
    expect(noStart).toEqual({ title: "Read", state: "interrupted" });
    expect(nativeCancel).toMatchObject({ state: "canceled", durationMs: expect.any(Number) });
    expect(orphan).toEqual({ title: "Test", state: "cancelled" });
    expect(structuredFailure).toEqual({ title: "Lookup", state: "failed", detail: "Lookup failed\nCheck the file name" });
  } finally {
    adapters.codex.sessions[0]?.wait?.resolve({ text: "", status: "cancelled" });
    await sending.catch(() => {});
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("chat resolves agent references and stores search queries verbatim", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, await loadWorkspace(sandbox.repo), adapters);
  adapters.codex.hold = true;
  try {
    const sending = core.send("Trace the MCP calls");
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const session = adapters.codex.sessions[0]!;
    const actorId = core.main.id;
    session.sink.emit({
      type: "tool", id: "message", state: "running",
      ...describeClaudeTool("mcp__codebun__send_message", { target: actorId, message: "Continue" }),
    });
    session.sink.emit({ type: "tool", id: "message", title: "", state: "completed" });
    session.sink.emit({
      type: "tool", id: "history", state: "completed",
      ...describeClaudeTool("mcp__codebun__tool_call", { name: "search_history", arguments: { query: actorId } }),
    });
    session.wait!.resolve({ text: "Done", status: "completed" });
    await sending;

    const steps = core.messages().filter((message) => message.role === "activity").map((message) => parseStep(message.text));
    expect(steps.map((step) => step.target)).toEqual([core.main.name, actorId]);
    expect(steps.map((step) => step.state)).toEqual(["completed", "completed"]);
    const events = store.toolEvents(core.conversation.id, actorId);
    expect(events).toHaveLength(3);
    for (const entry of [...steps, ...events]) expect(entry).not.toHaveProperty("targetIsAgent");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("the status line names the newest activity of the current turn", () => {
  const row = (role: Message["role"], text = ""): Message => ({
    id: 0,
    role,
    text,
    conversationId: "c",
    actorId: "p",
    recordedAt: "2026-11-06T12:00:00Z",
  });
  const running = JSON.stringify({
    title: "Bash",
    kind: "run",
    target: "bun test",
    state: "running",
  });
  const done = JSON.stringify({
    title: "Bash",
    kind: "run",
    target: "bun test",
    state: "completed",
  });
  expect(currentActivity([row("user")], "starting")).toBe(
    "Conectando ao agente",
  );
  expect(currentActivity([row("user"), row("reasoning")], "running")).toBe(
    "Pensando",
  );
  expect(
    currentActivity([row("user"), row("activity", running)], "running"),
  ).toBe("Executando bun test");
  expect(currentActivity([row("user"), row("activity", done)], "running")).toBe(
    "Trabalhando",
  );
  expect(currentActivity([row("user"), row("assistant")], "running")).toBe(
    "Escrevendo a resposta",
  );
  expect(currentActivity([
    row("user"), row("activity", running),
    { ...row("assistant", "Relatório recebido"), sender: { id: "delegate", name: "Lia", engine: "codex" } },
  ], "running")).toBe("Executando bun test");
  expect(currentActivity([row("reasoning"), row("user")], "running")).toBe(
    "Trabalhando",
  );
  expect(currentActivity([row("user")], "cancelling")).toBe("Interrompendo");
});

test("workspace search ranks names over paths and references split back into chips", () => {
  const files = [
    "app/ui/LoginForm.tsx",
    "app/auth/login.ts",
    "docs/how-to-login.md",
    "README.md",
  ];
  expect(searchFiles(files, "login")).toEqual([
    "app/auth/login.ts",
    "app/ui/LoginForm.tsx",
    "docs/how-to-login.md",
  ]);
  expect(searchFiles(files, "auth/")).toEqual(["app/auth/login.ts"]);
  expect(searchFiles(["app/", "app/auth/", "app/authority.ts"], "auth")[0]).toBe("app/auth/");
  const sent = composeMessage("Veja", [
    { id: "1", kind: "file", name: "a b.png", path: "/tmp/a b.png" },
  ]);
  expect(splitReferences(sent)).toEqual({
    text: "Veja",
    files: ["/tmp/a b.png"],
  });
  const quoted =
    "Arquivos de referência (leia conforme necessário):\nnão é lista";
  expect(splitReferences(quoted)).toEqual({ text: quoted, files: [] });
});

test("an ACP command that only arrives in a later update replaces the shell's name", () => {
  const emitted: unknown[] = [];
  const receive = acpUpdateListener("Cursor", { emit: (event: unknown) => emitted.push(event) } as never, new AcpSessionState());
  const update = (fields: object) => receive("session/update", { update: { toolCallId: "call-1", ...fields } });
  update({ sessionUpdate: "tool_call", kind: "execute", title: "bash", rawInput: {} });
  update({ sessionUpdate: "tool_call_update", title: null, rawInput: { command: "bun test" } });
  expect(emitted.at(-1)).toMatchObject({ kind: "run", target: "bun test" });
  update({ sessionUpdate: "tool_call_update", status: "cancelled", rawInput: {} });
  expect(emitted.at(-1)).toMatchObject({ kind: "run", target: "bun test", state: "cancelled" });
  update({ sessionUpdate: "tool_call_update", kind: "execute", title: "bash" });
  expect(emitted.at(-1)).not.toMatchObject({ target: "bun test" });
});
