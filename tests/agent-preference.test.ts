import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { engines } from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture } from "./helpers";

test.each(engines)(
  "last selected %s survives a closed store and a new conversation",
  async (engine) => {
    const sandbox = await fixture();
    const path = join(sandbox.directory, "state/db");
    const workspace = await loadWorkspace(sandbox.repo);
    const adapters = fakeAdapters();
    let core = createCoordinator(new Store(path), workspace, adapters);
    try {
      await core.switch(engine);
      const oldId = core.conversation.id;
      await core.shutdown();
      core = createCoordinator(new Store(path), workspace, adapters);
      expect(core.conversation.id).not.toBe(oldId);
      expect(core.main.engine).toBe(engine);
      await core.modelOptions();
      expect(adapters[engine].sessions).toHaveLength(2);
      expect(core.messages()).toHaveLength(0);
    } finally {
      await core.shutdown();
      await sandbox.cleanup();
    }
  },
);

test("resuming a conversation preserves its agent; failed switches do not replace the preference", async () => {
  const sandbox = await fixture();
  const path = join(sandbox.directory, "state/db");
  const workspace = await loadWorkspace(sandbox.repo);
  const adapters = fakeAdapters();
  let core = createCoordinator(new Store(path), workspace, adapters);
  try {
    await core.switch("claude");
    const claudeConversation = core.conversation.id;
    await core.shutdown();
    core = createCoordinator(new Store(path), workspace, adapters);
    await core.switch("antigravity");
    adapters.codex.failOpen = true;
    await expect(core.switch("codex")).rejects.toThrow("Cannot connect");
    expect(core.store.preference("engine")).toBe("antigravity");
    await core.shutdown();
    core = createCoordinator(
      new Store(path),
      workspace,
      adapters,
      { resumeId: claudeConversation },
    );
    expect(core.main.engine).toBe("claude");
    expect(core.store.preference("engine")).toBe("antigravity");
    await core.shutdown();
    const anotherWorkspace = await loadWorkspace(sandbox.directory);
    core = createCoordinator(new Store(path), anotherWorkspace, adapters);
    expect(core.main.engine).toBe("antigravity");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("an invalid stored agent falls back to Codex", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  store.setPreference("engine", "removed-provider");
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    fakeAdapters(),
  );
  try {
    expect(core.main.engine).toBe("codex");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
