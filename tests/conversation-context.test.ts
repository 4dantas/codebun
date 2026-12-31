import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

test("conversation context is labeled, sent once per native session, updated and cleared without transcript echoes", async () => {
  const f = await fixture();
  const workspace = await loadWorkspace(f.repo);
  const path = join(f.directory, "context/db");
  let store = new Store(path);
  const adapters = fakeAdapters();
  let core = createCoordinator(store, workspace, adapters);
  const id = core.conversation.id;
  const key = `conversation-instructions:${id}`;
  try {
    store.setPreference(key, "BOT_CONTEXT_FIRST");
    await core.send("First request");
    const native = adapters.codex.sessions[0]!;
    expect(native.prompts[0]).toContain("CODEBUN CONVERSATION CONTEXT");
    expect(native.prompts[0]).toContain("BOT_CONTEXT_FIRST");
    await core.send("Second request");
    expect(native.prompts[1]).not.toContain("BOT_CONTEXT_FIRST");
    store.setPreference(key, "BOT_CONTEXT_UPDATED");
    await core.send("Third request");
    expect(native.prompts[2]).toContain("BOT_CONTEXT_UPDATED");
    expect(native.prompts[2]).not.toContain("BOT_CONTEXT_FIRST");
    store.setPreference(key, "");
    await core.send("Continue without the bot");
    expect(native.prompts[3]).toContain("Disregard previous conversation-specific instructions");
    expect(native.prompts[3]).not.toContain("BOT_CONTEXT_UPDATED");
    await core.send("Ordinary follow-up");
    expect(native.prompts[4]).not.toContain("CODEBUN CONVERSATION CONTEXT");
    store.setPreference(key, "BOT_CONTEXT_RESTORED");
    await core.switch("claude");
    await core.send("New native engine");
    expect(adapters.claude.sessions.at(-1)!.prompts.at(-1)).toContain("BOT_CONTEXT_RESTORED");
    await core.shutdown();
    store = new Store(path);
    core = createCoordinator(store, workspace, adapters, { resumeId: id });
    await core.send("After restart");
    expect(adapters.claude.sessions.at(-1)!.prompts.at(-1)).not.toContain("CODEBUN CONVERSATION CONTEXT");
    await core.send("/clear", true);
    expect(adapters.claude.sessions.at(-1)!.prompts.at(-1)).toBe("/clear");
    await core.shutdown();
    store = new Store(path);
    core = createCoordinator(store, workspace, adapters, { resumeId: id });
    await core.send("After native context reset and reopen");
    expect(adapters.claude.sessions.at(-1)!.prompts.at(-1)).toContain("BOT_CONTEXT_RESTORED");
    store.setPreference(key, "");
    await core.send("Remove restored instructions");
    expect(adapters.claude.sessions.at(-1)!.prompts.at(-1)).toContain("Disregard previous conversation-specific instructions");
    await core.shutdown();
    store = new Store(path);
    core = createCoordinator(store, workspace, adapters, { resumeId: id });
    await core.send("After removal and restart");
    expect(adapters.claude.sessions.at(-1)!.prompts.at(-1)).not.toContain("CODEBUN CONVERSATION CONTEXT");
    expect(store.messages(id).filter((row) => row.role === "user").every((row) => !row.text.includes("BOT_CONTEXT_"))).toBe(true);
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});

test("empty instructions on a new native session do not send a clearing directive", async () => {
  const f = await fixture();
  const store = new Store(join(f.directory, "context/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, await loadWorkspace(f.repo), adapters);
  try {
    store.setPreference(`conversation-instructions:${core.conversation.id}`, "");
    await core.send("New bot without instructions");
    expect(adapters.codex.sessions[0]!.prompts[0]).not.toContain("CODEBUN CONVERSATION CONTEXT");
    await core.switch("claude");
    await core.send("Another native session");
    expect(adapters.claude.sessions[0]!.prompts[0]).not.toContain("CODEBUN CONVERSATION CONTEXT");
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});

test("cancelled context delivery retries, and edits during a turn are delivered on the following turn", async () => {
  const f = await fixture();
  const store = new Store(join(f.directory, "context/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, await loadWorkspace(f.repo), adapters);
  const key = `conversation-instructions:${core.conversation.id}`;
  try {
    store.setPreference(key, "CONTEXT_BEFORE_CANCEL");
    adapters.codex.hold = true;
    const cancelled = core.send("Cancelled request");
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const native = adapters.codex.sessions[0]!;
    native.wait!.resolve({ text: "", status: "cancelled" });
    await cancelled;
    const retry = core.send("Retry request");
    await until(() => !!native.wait);
    expect(native.prompts.at(-1)).toContain("CONTEXT_BEFORE_CANCEL");
    store.setPreference(key, "CONTEXT_CHANGED_DURING_TURN");
    native.wait!.resolve({ text: "Done", status: "completed" });
    await retry;
    adapters.codex.hold = false;
    await core.send("Next request");
    expect(native.prompts.at(-1)).toContain("CONTEXT_CHANGED_DURING_TURN");
    await core.send("No duplicate");
    expect(native.prompts.at(-1)).not.toContain("CODEBUN CONVERSATION CONTEXT");
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});
