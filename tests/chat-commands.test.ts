import { expect, test } from "bun:test";
import { join } from "node:path";
import { describeAcpTool, describeClaudeTool, describeCodexItem } from "../src/adapters/engines/tool-activity";
import { runControlOperation } from "../src/adapters/mcp/control-operations";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import type { Coordinator } from "../src/application/coordinator";
import { createCoordinator } from "../src/composition/local-coordinator";
import { runLocalCommand } from "../src/composition/local-commands";
import { command, type CommandInterface, type Modal } from "../src/presentation/commands/commands";
import { slashCommands } from "../src/presentation/commands/slash-commands";
import { t } from "../src/i18n/core";
import { chatCommands } from "../desktop/src/host/commands/host-chat-commands";
import { fakeAdapters, fixture, until } from "./helpers";

async function openChat() {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const storePath = join(sandbox.directory, "state/db");
  const store = new Store(storePath);
  const workspace = await loadWorkspace(sandbox.repo);
  const core = createCoordinator(store, workspace, adapters);
  const modals: Modal[] = [];
  const opened: unknown[][] = [];
  const interfaceActions = {
    modal: (modal: Modal) => void modals.push(modal),
    selectTask: () => {},
    open: async (...target: unknown[]) => void opened.push(target),
    quit: async () => {},
    login: async () => {},
    files: () => {},
  } satisfies Omit<CommandInterface, "workspaceDiscovery">;
  const slash = (line: string) => runLocalCommand(core, line, interfaceActions);
  const close = async () => {
    await core.shutdown();
    await sandbox.cleanup();
  };
  return { core, store, storePath, workspace, adapters, modals, opened, interfaceActions, slash, close, repo: sandbox.repo };
}

async function failTurnAfterPartialReply(chat: Awaited<ReturnType<typeof openChat>>) {
  chat.adapters.codex.hold = true;
  const sending = chat.core.submitMessage("Fail this");
  await until(() => !!chat.adapters.codex.sessions[0]?.wait);
  const native = chat.adapters.codex.sessions[0]!;
  native.sink.emit({ type: "text", text: "Partial" });
  native.wait!.reject(new Error("The agent process exited"));
  return sending;
}

test("a reply that failed is recorded as failed, not as interrupted by the person", async () => {
  const chat = await openChat();
  try {
    expect(await failTurnAfterPartialReply(chat)).toBe(false);
    const reply = chat.core.messages().find((message) => message.text === "Partial")?.sender?.reply;
    expect(reply).toMatchObject({ failed: true });
    expect(reply).not.toHaveProperty("interrupted");
  } finally {
    await chat.close();
  }
});

test("removing a goal leaves new conversations out of goal mode, and a chosen goal mode survives a restart", async () => {
  const chat = await openChat();
  try {
    await chat.core.configure({ mode: "goal" });
    chat.core.conversation.goal = { objective: "Ship it", status: "paused", turns: 0 };
    await chat.core.removeGoal();
    expect(chat.store.preference("mode")).toBe("auto");
    await chat.core.configure({ mode: "goal" });
    await chat.core.shutdown();

    const olderInstall = new Store(chat.storePath);
    olderInstall.setPreference("goalDefaultRecovered", "");
    const chosen = createCoordinator(olderInstall, chat.workspace, chat.adapters);
    expect(chosen.conversation.mode).toBe("goal");
    await chosen.shutdown();
  } finally {
    await chat.close();
  }
});

test("a goal paused by CodeBun keeps the reason until it is resumed", async () => {
  const chat = await openChat();
  try {
    await chat.core.configure({ mode: "goal" });
    await failTurnAfterPartialReply(chat);
    expect(chat.core.goalStatus()).toMatchObject({ status: "paused", pauseReason: "The agent process exited" });
    const resumed = chat.core.resumeGoal();
    await until(() => !!chat.adapters.codex.sessions.at(-1)?.wait);
    expect(chat.core.goalStatus()?.pauseReason).toBeUndefined();
    await chat.core.stopMain();
    await resumed;
  } finally {
    await chat.close();
  }
});

async function submitAndSettle(core: Coordinator) {
  const restored: unknown[] = [];
  let settled = Promise.resolve<unknown>(undefined);
  const commands = chatCommands({
    core,
    isWelcomeScreen: false,
    options: { emit: (_name: string, payload: unknown) => restored.push(payload) },
    guarded: (_operation: string, work: () => Promise<unknown>) => void (settled = work()),
    submitUserMessage: (text: string) => core.submitMessage(text).catch(() => false),
  } as never);
  commands.submit({ text: "Fail this" });
  return { restored, settled: () => settled };
}

test("a failed turn gives the composer the message back only when the conversation did not keep it", async () => {
  const chat = await openChat();
  try {
    chat.adapters.codex.hold = true;
    const delivered = await submitAndSettle(chat.core);
    await until(() => !!chat.adapters.codex.sessions[0]?.wait);
    chat.adapters.codex.sessions[0]!.wait!.reject(new Error("boom"));
    await delivered.settled();
    expect(delivered.restored).toEqual([]);

    chat.core.main.state = "unknown";
    const refused = await submitAndSettle(chat.core);
    await refused.settled();
    expect(refused.restored).toEqual([{ text: "Fail this", attachments: [] }]);
  } finally {
    chat.core.main.state = "idle";
    await chat.close();
  }
});

test("/reconcile with nothing interrupted only says so and writes nothing in the conversation", async () => {
  const chat = await openChat();
  try {
    await chat.slash("/reconcile");
    expect(chat.modals.at(-1)!.text).toBe(t("cmd.nothingToReconcile"));
    expect(chat.core.messages()).toEqual([]);
    chat.core.main.state = "unknown";
    await chat.slash("/reconcile");
    expect(chat.modals.at(-1)!.text).toContain(t("cmd.reconcileText"));
    expect(chat.core.messages()).toHaveLength(1);
  } finally {
    chat.core.main.state = "idle";
    await chat.close();
  }
});

test("/reconcile with the principal idle does not point at the confirmation bar", async () => {
  const chat = await openChat();
  try {
    chat.store.saveOperation("change:half", {
      changeId: "half",
      conversationId: chat.core.conversation.id,
      status: "partial",
    });
    await chat.slash("/reconcile");
    expect(chat.modals.at(-1)!.text).toContain(t("cmd.reconcileIdleText"));
    expect(chat.modals.at(-1)!.text).not.toContain(t("cmd.reconcileText"));
  } finally {
    await chat.close();
  }
});

test("a steer that falls back to a turn which fails still drops the saved draft", async () => {
  const chat = await openChat();
  try {
    chat.adapters.codex.hold = true;
    const draftKey = `draft:${chat.core.conversation.id}`;
    chat.store.setPreference(draftKey, "Fail this");
    const restored: unknown[] = [];
    let settled = Promise.resolve<unknown>(undefined);
    chatCommands({
      core: chat.core,
      isWelcomeScreen: false,
      options: { emit: (_name: string, payload: unknown) => restored.push(payload) },
      guarded: (_operation: string, work: () => Promise<unknown>) => void (settled = work()),
      toast: () => {},
    } as never).steer({ text: "Fail this" });
    await until(() => !!chat.adapters.codex.sessions[0]?.wait);
    chat.adapters.codex.sessions[0]!.wait!.reject(new Error("boom"));
    await settled;
    expect(restored).toEqual([]);
    expect(chat.store.preference(draftKey)).toBe("");
  } finally {
    await chat.close();
  }
});

test("/help lists exactly the commands that exist", async () => {
  const chat = await openChat();
  try {
    await chat.slash("/help");
    const cited = chat.modals.at(-1)!.text!.match(/(?<=^|\s)\/[a-z][a-z-]*/gm)!;
    expect([...new Set(cited)].sort()).toEqual(slashCommands(true).map((command) => command.name).sort());
    for (const usage of ["/reconcile confirm", "/usage refresh", "/history ID", "/goal status|pause|resume|remove"])
      expect(chat.modals.at(-1)!.text).toContain(`${usage}  `);
  } finally {
    await chat.close();
  }
});

test("/plugins and /mcp with nothing to list explain where to add one", async () => {
  const chat = await openChat();
  try {
    const workspaceDiscovery = { inventory: async () => [] } as unknown as CommandInterface["workspaceDiscovery"];
    for (const line of ["/plugins", "/mcp"]) {
      await command(chat.core, line, { ...chat.interfaceActions, workspaceDiscovery });
      expect(chat.modals.at(-1)).toMatchObject({ choices: [], text: t("cmd.noResources") });
    }
  } finally {
    await chat.close();
  }
});

test("/skill without a file answers with its usage", async () => {
  const chat = await openChat();
  try {
    await expect(chat.slash("/skill")).rejects.toThrow(t("cmd.skillUsage"));
    await expect(chat.slash(`/skill ${chat.repo}`)).rejects.toThrow(t("cmd.skillUsage"));
  } finally {
    await chat.close();
  }
});

test("/history names who spoke instead of the stored role and engine ids", async () => {
  const chat = await openChat();
  try {
    await chat.core.submitMessage("Hello");
    await chat.slash("/history");
    const text = chat.modals.at(-1)!.text!;
    expect(text).toContain(`] ${t("cmd.roleUser")}\nHello`);
    expect(text).toContain(`] ${t("cmd.roleAssistant")} · `);
    expect(text).not.toMatch(/\] (user|assistant)\b|· codex\n/);
  } finally {
    await chat.close();
  }
});

test("/new hands its text to the same path as the new session button", async () => {
  const chat = await openChat();
  try {
    await chat.slash("/new fix the header");
    await chat.slash("/new");
    expect(chat.opened).toEqual([
      [chat.repo, undefined, "fix the header"],
      [chat.repo, undefined, ""],
    ]);
  } finally {
    await chat.close();
  }
});

test("show_in_panel does not claim to have shown something in a conversation no window has open", async () => {
  const emitted: unknown[] = [];
  const core = {
    conversation: { id: "c1" },
    editor: { isConversationOpen: () => false },
    emit: (...event: unknown[]) => emitted.push(event),
  } as unknown as Coordinator;
  const answer = await runControlOperation(core, "a", "show_in_panel", { url: "https://example.com" });
  expect(answer).toEqual({ shown: false, reason: t("control.panelNotOpen") });
  expect(emitted).toHaveLength(1);
});

test("the question tool has a readable title in every engine", () => {
  const questions = [{ question: "Which folder?" }];
  const expected = { title: t("tool.question"), target: "Which folder?" };
  expect(describeClaudeTool("AskUserQuestion", { questions })).toMatchObject(expected);
  expect(describeCodexItem({ type: "dynamicToolCall", tool: "request_user_input", arguments: { questions } })).toMatchObject(expected);
  expect(describeAcpTool({ kind: "other", title: "question", rawInput: { questions } })).toMatchObject(expected);
});

test("an ACP terminal call shows its command instead of the shell's name", () => {
  expect(describeAcpTool({ kind: "execute", title: "bash", rawInput: { command: "bun test" } }))
    .toMatchObject({ kind: "run", target: "bun test" });
});
