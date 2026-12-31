import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import { composeMessage, splitReferences } from "../../src/adapters/workspace/composer-content";
import { defaultExecutionSettings } from "../../src/domain/execution-settings";
import { indexMentions } from "../../src/domain/message-mentions";
import { fixture, until } from "../../tests/helpers";
import type { RemoteState } from "../src/contracts/remote";
import { presentMessage, visiblePrompt } from "../src/host/sessions/message-mentions";
import { machineMentionText, mentionAttachment, terminalMentionText } from "../src/host/workspace/mentions";
import { openWorkspace } from "./execution-workspace.fixture";

const machine = { id: "ssh-runner", name: "Andromeda", kind: "ssh" as const };
const reference = machineMentionText(machine, {
  ...defaultExecutionSettings,
  remoteTargets: [machine.id],
  credentials: true,
  internet: true,
});
const machineContext = mentionAttachment("machine", machine.name, reference);
const draft = "🦊🦊🦊 confira @Andromeda em dev e prod";

test("the native transcript separates mentions from the prompt delivered to the agent", async () => {
  const { host, native, shutdown } = await openWorkspace();
  try {
    host.handlers.submit({ text: draft, attachments: [machineContext] });
    await until(() => !!native.codex.sessions[0]?.prompts.length && !host.core.main.busy);
    expect(native.codex.sessions[0]!.prompts[0]).toContain(reference);
    expect(host.core.conversation.title).toBe(draft);
    const { transcript } = await host.handlers.ready(undefined);
    const sent = transcript.rows.find((row) => row.role === "user");
    expect(sent?.text).toBe(draft);
    expect(sent?.mentions).toEqual([{ name: machine.name, machineKind: "ssh", text: reference }]);
    const remote = await host.remoteCall({ name: "ready" }) as RemoteState;
    expect(remote.transcript.rows.find((row) => row.role === "user")?.text).toBe(draft);
    expect(JSON.stringify(remote.transcript)).not.toContain(machine.id);
    const prompts = await host.handlers.promptContext(undefined);
    expect(prompts.history[0]?.text).toBe(draft);
  } finally {
    await shutdown();
  }
});

test("queued terminal, session and git mentions keep files and ordinary pasted text visible", async () => {
  const { host, native, shutdown } = await openWorkspace();
  const written = "Compare @terminal: dev @conversa: logs @changes @branch";
  const attachments = [
    mentionAttachment("terminal", "terminal: dev", terminalMentionText("dev", "line\n\nmore")),
    mentionAttachment("paste", "Pasted text", "keep this paragraph"),
    mentionAttachment("session", "conversa: logs", "Conversation: logs\n\nUser:\nhello"),
    mentionAttachment("changes", "changes", "Working tree changes\n\npatch"),
    mentionAttachment("branch", "branch", "Branch dev against main\n\npatch"),
    { id: "file", kind: "file" as const, name: "test.ts", path: "/tmp/test.ts" },
  ];
  try {
    native.codex.hold = true;
    const running = host.core.send("First request");
    await until(() => !!native.codex.sessions[0]?.wait);
    const agent = native.codex.sessions[0]!;
    host.handlers.submit({ text: written, attachments });
    await until(() => host.core.queuedMessages.length > 0);
    const remote = await host.remoteCall({ name: "ready" }) as RemoteState;
    expect(remote.snapshot.queue[0]?.text).toBe(written);
    expect(remote.snapshot.queue[0]?.attachments).toBeUndefined();
    expect(host.core.queuedMessages[0]?.attachments).toEqual(attachments);
    agent.wait!.resolve({ status: "completed", text: "done" });
    await until(() => agent.prompts.length === 2);
    expect(agent.prompts[1]).toContain(composeMessage(written, attachments));
    agent.wait!.resolve({ status: "completed", text: "done" });
    await running;
    const { transcript } = await host.handlers.ready(undefined);
    const sent = transcript.rows.findLast((row) => row.role === "user")!;
    expect(splitReferences(sent.text)).toEqual({ text: written + "\n\nkeep this paragraph", files: ["/tmp/test.ts"] });
    expect(sent.mentions?.map((mention) => mention.name)).toEqual(["terminal: dev", "conversa: logs", "changes", "branch"]);
  } finally {
    await shutdown();
  }
});

test("existing machine references and new mention metadata survive a v4 database upgrade and reopen", async () => {
  const sandbox = await fixture();
  const path = join(sandbox.directory, "mentions.db");
  const legacy = new Database(path);
  const text = composeMessage(draft, [machineContext]);
  legacy.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, actor_id TEXT, role TEXT, text TEXT, engine TEXT, sender TEXT, recorded_at TEXT);
    PRAGMA user_version=4;`);
  legacy.query("INSERT INTO messages(conversation_id, actor_id, role, text) VALUES('chat', 'principal:a', 'user', ?)").run(text);
  legacy.close();
  let store = new Store(path);
  try {
    const second = store.addMessage("chat", "principal:a", {
      role: "user",
      content: indexMentions(text, draft, [machineContext]),
    });
    store.close();
    store = new Store(path);
    const rows = store.transcript("chat");
    expect(rows.map((row) => row.text)).toEqual([text, text]);
    expect(rows.map(presentMessage).map((row) => row.text)).toEqual([draft, draft]);
    expect(store.transcriptRows("chat", [second]).map(presentMessage)[0]?.mentions?.[0]?.text).toBe(reference);
    expect(presentMessage({ ...rows[0]!, role: "assistant" }).text).toBe(text);
  } finally {
    store.close();
    await sandbox.cleanup();
  }
});

test("malformed references and ordinary prose stay literal", () => {
  for (const text of [
    reference,
    "example\n\n" + reference,
    "@Andromeda-dev\n\n" + reference,
    "admin@Andromeda\n\n" + reference,
    draft + "\n\nCodeBun machine reference: {}",
    draft + "\n\n" + reference + "\nmy own words",
    draft + "\n\nTerminal output: dev\n\nmy own words",
  ]) expect(visiblePrompt({ text })).toBe(text);
});

test("goal cards keep inline references compact while the active goal keeps the full context", async () => {
  const { host, native, shutdown } = await openWorkspace();
  const written = "Compare @Andromeda e @Andromeda 2 com @terminal: dev";
  const second = machineMentionText({ ...machine, id: "other" }, defaultExecutionSettings);
  const attachments = [
    machineContext,
    mentionAttachment("second", "Andromeda 2", second),
    mentionAttachment("terminal", "terminal: dev", terminalMentionText("dev", "details")),
  ];
  try {
    await host.core.switch("codex", { mode: "goal" });
    native.codex.hold = true;
    const prompt = composeMessage(written, attachments);
    const running = host.core.submitMessage(prompt, { draft: written, attachments });
    await until(() => !!native.codex.sessions[0]?.wait);
    expect(host.core.conversation.goal?.objective).toBe(prompt);
    expect(host.snapshot().goal?.objective).toBe(written);
    const { transcript } = await host.handlers.ready(undefined);
    const sent = transcript.rows.find((row) => row.role === "user");
    expect(sent?.mentions?.map((mention) => mention.name)).toEqual(["Andromeda", "Andromeda 2", "terminal: dev"]);
    expect(sent?.text).toBe(written);
    await host.core.stopMain();
    await running;
  } finally {
    await shutdown();
  }
});
