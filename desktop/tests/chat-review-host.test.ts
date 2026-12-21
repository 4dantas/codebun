import { expect, test } from "bun:test";
import { join } from "node:path";
import { Host } from "../src/host/host";
import { fixture, fakeAdapters, until } from "../../tests/helpers";
import { createCheckpoint } from "../../src/adapters/workspace/changes";

test("chat review only accepts retained checkpoints from this session and an available project", async () => {
  const harness = await fixture();
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: harness.repo,
    native: fakeAdapters(),
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  try {
    await host.start();
    const conversation = host.core.conversation;
    const rootId = conversation.workspace.activeRootId;
    const checkpoint = await createCheckpoint(harness.repo, conversation.id);
    await Bun.write(join(harness.repo, "new.md"), "# From the chat\n");
    const review = await host.handlers.checkpointReview({
      rootId,
      ref: checkpoint.ref,
    });
    expect(review.truncated).toBe(false);
    expect(review.latin1Paths).toEqual([]);
    await expect(
      (async () => host.handlers.fileSave({ path: "/outside/the/project", text: "x", expectedMtimeMs: 1 }))(),
    ).rejects.toMatchObject({ code: "FILE_OUTSIDE_PROJECT" });
    expect(review.patch).toContain("+# From the chat");
    await expect(
      host.handlers.checkpointReview({
        rootId: "unknown-root",
        ref: checkpoint.ref,
      }),
    ).rejects.toThrow();
    const foreign = await createCheckpoint(
      harness.repo,
      "another-conversation",
    );
    await expect(
      host.handlers.checkpointReview({ rootId, ref: foreign.ref }),
    ).rejects.toThrow();
    await expect(
      host.handlers.checkpointReview({ rootId, ref: "HEAD" }),
    ).rejects.toThrow();
  } finally {
    await host.shutdown();
    await harness.cleanup();
  }
});

test("the disabled Git feature leaves editing delegates and chat checkpoints available", async () => {
  const harness = await fixture();
  const native = fakeAdapters();
  native.claude.hold = true;
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: harness.repo,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  try {
    await host.start();
    host.handlers.featureEnable({ id: "git", enabled: false });
    expect(host.snapshot().features.git).toBe(false);
    host.handlers.pluginConnect({ id: "codex" });
    host.handlers.pluginConnect({ id: "claude" });
    host.core.setReviewDeliveries(false);

    expect(await host.core.send("Record a checkpoint")).toBe(true);
    const [checkpoint] = await host.handlers.checkpointList({});
    expect(checkpoint).toBeDefined();
    const principal = host.core.main.id;
    const task = await host.core.spawn(principal, {
      engine: "claude",
      editing: true,
      prompt: "Edit main.txt",
    });
    await until(() => !!native.claude.sessions[0]?.wait);
    const edit = native.claude.sessions[0]!;
    expect(edit.options.cwd).not.toBe(harness.repo);
    await Bun.write(
      join(edit.options.cwd, "main.txt"),
      "delegate edit\nsecond\nthird\n",
    );
    edit.wait!.resolve({ status: "completed", text: "Edited main.txt" });
    expect((await host.core.waitTask(principal, task.id)).state).toBe(
      "completed",
    );
    const review = host.core.review(principal, task.id);
    await expect(
      host.core.apply(principal, task.id, "stale"),
    ).rejects.toThrow();
    expect(await Bun.file(join(harness.repo, "main.txt")).text()).toBe(
      "first\nsecond\nthird\n",
    );
    expect(
      (await host.core.apply(principal, task.id, review.revision)).status,
    ).toBe("applied");
    expect(await Bun.file(join(harness.repo, "main.txt")).text()).toBe(
      "delegate edit\nsecond\nthird\n",
    );

    const { ref, rootId } = checkpoint!;
    expect(
      (await host.handlers.checkpointReview({ ref, rootId })).patch,
    ).toContain("+delegate edit");
    expect(
      (await host.handlers.checkpointRestore({ ref, rootId })).status,
    ).toBe("applied");
    expect(await Bun.file(join(harness.repo, "main.txt")).text()).toBe(
      "first\nsecond\nthird\n",
    );
  } finally {
    native.claude.sessions[0]?.wait?.resolve({ status: "cancelled", text: "" });
    await host.shutdown();
    await harness.cleanup();
  }
});
