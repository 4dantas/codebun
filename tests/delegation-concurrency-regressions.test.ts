import { expect, test } from "bun:test";
import { join } from "node:path";
import { deferred } from "../src/adapters/engines/rpc";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createCoordinator } from "../src/composition/local-coordinator";
import { t } from "../src/i18n/core";
import { fakeAdapters, fixture, until } from "./helpers";

async function createHarness() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state.db")),
    workspace,
    adapters,
  );
  return { core, adapters, cleanup: sandbox.cleanup };
}

test("a principal send releases the actor when the active root is unavailable", async () => {
  const { core, cleanup } = await createHarness();
  const root = core.conversation.workspace.folders[0]!;
  try {
    root.available = false;
    expect(await core.send("Send while the root is unavailable")).toBe(false);
    expect(core.notice).toBe(t("workspace.activeUnavailable"));
    expect(core.main.state).toBe("idle");
    expect(core.main.busy).toBeUndefined();
    root.available = true;
    expect(await core.send("Send after the root is available again")).toBe(true);
  } finally {
    await core.shutdown();
    await cleanup();
  }
});

test("stopMain sees a read-only delegate spawned in the same turn", async () => {
  const { core, adapters, cleanup } = await createHarness();
  const release = deferred<void>();
  const openSession = adapters.claude.open.bind(adapters.claude);
  adapters.claude.open = async (options, sink) => {
    await release.promise;
    return openSession(options, sink);
  };
  try {
    core.setLimits({ maxActors: 2, maxDepth: 1 });
    const spawning = core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Read the workspace",
      editing: false,
    });
    const stopping = core.stopMain();
    const task = await spawning;
    await stopping;
    expect(core.tasks.find((candidate) => candidate.id === task.id)?.state).toBe("cancelling");
    release.resolve();
    expect((await core.waitTask(core.main.id, task.id)).state).toBe("cancelled");
    expect(adapters.claude.sessions[0]?.prompts).toEqual([]);
  } finally {
    release.resolve();
    await core.shutdown();
    await cleanup();
  }
});

test("raising capacity and lowering depth cancels a newly unsupported queued delegate", async () => {
  const { core, adapters, cleanup } = await createHarness();
  adapters.claude.hold = true;
  try {
    core.setLimits({ maxActors: 2, maxDepth: 2 });
    const parent = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Hold the delegate slot",
    });
    await until(() => !!adapters.claude.sessions[0]?.wait);
    const child = await core.spawn(parent.id, {
      engine: "claude",
      prompt: "Wait for a delegate slot",
    });
    expect(child.depth).toBe(2);
    expect(child.state).toBe("queued");

    const pumping = core.startQueuedTasks();
    core.setLimits({ maxActors: 3, maxDepth: 1 });
    await pumping;
    await until(() => !core.pumping);

    expect(core.tasks.find((candidate) => candidate.id === child.id)?.state).toBe("cancelled");
    expect(core.actors.has(child.id)).toBe(false);
  } finally {
    await core.stopMain();
    await core.shutdown();
    await cleanup();
  }
});
