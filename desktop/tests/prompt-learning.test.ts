import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import type { Conversation } from "../../src/domain/types";
import { fixture } from "../../tests/helpers";
import { promptCommands } from "../src/host/commands/prompt-commands";

function conversation(id: string, rootId: string): Conversation {
  return {
    id,
    workspace: { id: "workspace", activeRootId: rootId, folders: [], name: "app" },
    createdAt: new Date().toISOString(),
    title: id,
    generation: 0,
    mode: "auto",
    engine: "codex",
  };
}

const accepted = { fingerprint: "0123456789abcdef", retained: 1, features: [0, 1, 1, 0, 0.2, 0.5], saved: 4 };

test("context distinguishes session, project and personal history, without assistant, calls, drafts or reference blocks", async () => {
  const harness = await fixture();
  const store = new Store(join(harness.directory, "history.db"));
  try {
    const current = conversation("active", "app");
    for (const chat of [current, conversation("other", "app"), conversation("third", "web")])
      store.saveConversation(chat);
    const commands = promptCommands(() => ({ conversation: current, store }));
    store.addMessage("third", "main", { role: "user", content: "global" });
    store.addMessage("other", "main", { role: "user", content: "same project" });
    store.addMessage("active", "main", { role: "user", content: 'current\n\nReferenced files:\n- "/home/file.rs"' });
    store.addMessage("active", "main", { role: "assistant", content: "reply" });
    store.addMessage("active", "call:1", { role: "user", content: "phone" });
    store.setPreference("draft:active", "unsent");
    expect(commands.promptContext().history).toEqual([
      { text: "current", scope: "session" },
      { text: "same project", scope: "project" },
      { text: "global", scope: "personal" },
    ]);
  } finally {
    store.close();
    await harness.cleanup();
  }
});

test("learning survives reopening, stays scoped to the project and forgets revoked corrections", async () => {
  const harness = await fixture();
  const path = join(harness.directory, "state.db");
  let store = new Store(path);
  let current = conversation("first", "app");
  const commands = promptCommands(() => ({ conversation: current, store }));
  try {
    commands.recordPromptLearning({
      rootId: "app",
      feedback: [accepted],
      corrections: [["code bom", "CodeBun", 3]],
    });
    store.close();
    store = new Store(path);
    current = conversation("second", "web");
    expect(commands.promptContext().feedback).toEqual([]);
    expect(commands.promptContext().corrections).toEqual([]);
    current = conversation("third", "app");
    expect(commands.promptContext().corrections).toEqual([["code bom", "CodeBun", 3]]);
    commands.recordPromptLearning({
      rootId: "app",
      feedback: [{ ...accepted, retained: 0.5, saved: 2 }],
      corrections: [["code bom", "", 0]],
    });
    expect(commands.promptStatistics()).toEqual({ accepted: 1, evaluated: 2, saved: 6 });
    expect(commands.promptContext().corrections).toEqual([]);
    commands.recordPromptLearning({ rootId: "app", feedback: Array(300).fill(accepted), corrections: [] });
    expect(commands.promptContext().feedback).toHaveLength(256);
  } finally {
    store.close();
    await harness.cleanup();
  }
});
