import { expect, test } from "bun:test";
import { join } from "node:path";
import { saveAgentAccount } from "../src/application/agent-accounts";
import { spacesKey } from "../src/application/project-spaces";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createCoordinator } from "../src/composition/local-coordinator";
import { FakeAdapter, fakeAdapters, fixture, until } from "./helpers";

test("a session follows the same agent's account when its space turns the original login off", async () => {
  const sandbox = await fixture();
  const databasePath = join(sandbox.directory, "db");
  const store = new Store(databasePath);
  const workspace = await loadWorkspace(sandbox.repo);
  const account = saveAgentAccount(store, workspace.id, { engine: "claude", tag: "Trabalho", create: true });
  const adapters = () => ({ ...fakeAdapters(), [account]: new FakeAdapter(account) });
  store.setPreference(spacesKey, JSON.stringify({
    spaces: ["default", "work"].map(space => ({ id: space, name: space, icon: "Layers", color: "accent" })),
    membership: { [workspace.id]: "work" },
  }));
  store.setPreference("engine", "claude");
  const original = createCoordinator(store, workspace, adapters(), {
    initialConversation: { engine: "claude", mode: "auto", model: "claude-opus-5-5", effort: "high" },
  });
  const conversationId = original.conversation.id;
  let restored: ReturnType<typeof createCoordinator> | undefined;
  let fresh: ReturnType<typeof createCoordinator> | undefined;
  try {
    original.setAvailability("space", { agents: ["codex", "claude", account] });
    expect(original.conversation.engine).toBe("claude");
    original.setAvailability("space", { agents: ["codex", account] });
    await until(() => original.conversation.engine === account);
    expect(original.conversation).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
    await original.shutdown();

    const reopened = new Store(databasePath);
    reopened.saveConversation({ ...reopened.conversation(conversationId)!, engine: "claude" });
    restored = createCoordinator(reopened, workspace, adapters(), { resumeId: conversationId });
    expect(restored.conversation.engine).toBe(account);
    expect(restored.main.engine).toBe(account);
    expect(reopened.conversation(conversationId)?.engine).toBe(account);

    fresh = createCoordinator(new Store(databasePath), workspace, adapters());
    expect(fresh.conversation.engine).toBe(account);
  } finally {
    await fresh?.shutdown();
    await restored?.shutdown();
    await sandbox.cleanup();
  }
});

test("only new local agent processes inherit opted-in GitHub settings", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "db"));
  const workspace = await loadWorkspace(sandbox.repo);
  const adapters = fakeAdapters();
  const coordinator = createCoordinator(store, workspace, adapters);
  try {
    const choice = { mode: "account" as const, login: "company", https: true, sessions: true };
    store.setPreference("github:space:default", JSON.stringify(choice));
    await coordinator.spawn(coordinator.main.id, { engine: "claude", name: "Alice", prompt: "Analyze" });
    await until(() => adapters.claude.sessions.length === 1);
    store.setPreference("github:space:default", JSON.stringify({ ...choice, sessions: false }));
    await coordinator.spawn(coordinator.main.id, { engine: "claude", name: "Ben", prompt: "Analyze" });
    await until(() => adapters.claude.sessions.length === 2);
    expect(adapters.claude.sessions[0]?.options.githubAccount).toEqual(choice);
    expect(adapters.claude.sessions[1]?.options.githubAccount).toBeUndefined();
  } finally {
    await coordinator.shutdown();
    await sandbox.cleanup();
  }
});
