import { createCoordinator, type LocalCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createNativeAuthenticationError } from "../src/adapters/engines/native-authentication";
import { AuthenticationRequiredError } from "../src/application/authentication";
import type {
  EventSink,
  NativeSession,
  SessionOptions,
} from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { FakeAdapter, fakeAdapters, fixture, until } from "./helpers";

class LoginAdapter extends FakeAdapter {
  authenticated = false;
  failDuringTurn = false;
  attempts: SessionOptions[] = [];

  override async open(
    options: SessionOptions,
    sink: EventSink,
  ): Promise<NativeSession> {
    this.attempts.push(options);
    if (!this.authenticated) throw createNativeAuthenticationError(this.id);
    const session = await super.open(options, sink);
    if (this.failDuringTurn) {
      const turn = session.turn.bind(session);
      session.turn = async (prompt) => {
        await turn(prompt);
        throw createNativeAuthenticationError(this.id);
      };
    }
    return session;
  }
}

async function setup(maxActors = 4) {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "state/db");
  const adapters = { ...fakeAdapters(), claude: new LoginAdapter("claude") };
  const core = createCoordinator(
    new Store(path),
    workspace,
    adapters,
    { maxActors },
  );
  return { ...sandbox, path, workspace, adapters, core };
}

function blocked(core: LocalCoordinator, id: string) {
  const task = core.tasks.find((candidate) => candidate.id === id);
  return (
    task?.awaitingAuthentication &&
    task.state === "waiting" &&
    !core.actor(id).busy
  );
}

test("a missing principal login preserves the request and never sends it automatically after login", async () => {
  const harness = await setup();
  try {
    harness.core.conversation.engine = "claude";
    harness.core.main.engine = "claude";
    const principal = harness.core.main.id;
    expect(await harness.core.send("Keep this request for after login")).toBe(false);
    expect(harness.core.main.id).toBe(principal);
    expect(harness.core.main.state).toBe("idle");
    expect(harness.adapters.claude.sessions).toHaveLength(0);
    expect(harness.core.loginRequests).toHaveLength(1);
    const pending = harness.core.loginRequests[0]!.connection!;
    expect(pending.engine).toBe("claude");
    expect(pending.rootId).toBe(harness.workspace.activeRootId);

    harness.adapters.claude.authenticated = true;
    const connection = await harness.core.completeLogin("claude");
    expect(connection).toEqual(pending);
    await harness.core.switch(
      connection!.engine,
      { mode: connection!.mode, model: connection!.model, rootId: connection!.rootId },
    );
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(0);
    expect(harness.core.loginRequests).toHaveLength(0);
    expect(await harness.core.send("Keep this request for after login")).toBe(true);
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(1);
    expect(harness.adapters.claude.sessions[0]!.prompts[0]).toContain(
      "Keep this request for after login",
    );
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("login after a failed switch retains its exact mode, model and root while existing actors survive", async () => {
  const harness = await setup();
  try {
    const secondRoot = join(harness.directory, "second project");
    await mkdir(secondRoot);
    const secondWorkspace = await loadWorkspace(secondRoot);
    const target = secondWorkspace.folders[0]!;
    harness.workspace.folders.push(target);
    await harness.core.send("Original objective");
    const principal = harness.core.main;
    harness.adapters.antigravity.hold = true;
    const delegate = await harness.core.spawn(principal.id, {
      engine: "antigravity",
      prompt: "Continue independent work",
    });
    await until(() => !!harness.adapters.antigravity.sessions[0]?.wait);

    await expect(
      harness.core.switch("claude", { mode: "plan", model: "chosen-native-model", rootId: target.id }),
    ).rejects.toThrow(AuthenticationRequiredError);
    expect(harness.core.main).toBe(principal);
    expect(harness.core.conversation.engine).toBe("codex");
    expect(harness.core.conversation.workspace.activeRootId).toBe(
      harness.workspace.activeRootId,
    );
    expect(harness.core.tasks.find((task) => task.id === delegate.id)?.state).toBe(
      "running",
    );
    expect(await harness.core.send("Original principal is still usable")).toBe(true);

    harness.adapters.claude.authenticated = true;
    const connection = await harness.core.completeLogin("claude");
    expect(connection).toEqual({
      engine: "claude",
      mode: "plan",
      model: "chosen-native-model",
      rootId: target.id,
    });
    await harness.core.switch(
      connection!.engine,
      { mode: connection!.mode, model: connection!.model, rootId: connection!.rootId },
    );
    expect(harness.core.main.engine).toBe("claude");
    expect(harness.core.conversation.mode).toBe("plan");
    expect(harness.core.conversation.model).toBe("chosen-native-model");
    expect(harness.core.conversation.workspace.activeRootId).toBe(target.id);
    expect(harness.adapters.claude.sessions[0]!.options.cwd).toBe(secondRoot);
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(0);
    expect(harness.core.tasks.find((task) => task.id === delegate.id)?.state).toBe(
      "running",
    );
    harness.adapters.antigravity.sessions[0]!.wait!.resolve({
      text: "Independent work completed",
      status: "completed",
    });
    await until(
      () =>
        harness.core.tasks.find((task) => task.id === delegate.id)?.state ===
        "completed",
    );
    expect(harness.core.main.inbox.join("\n")).toContain(
      "Independent work completed",
    );
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("an undispatched editing delegate releases the queue and retries once in its original worktree after login", async () => {
  const harness = await setup(2);
  try {
    const delegate = await harness.core.spawn(harness.core.main.id, {
      engine: "claude",
      prompt: "Edit in the assigned worktree",
      editing: true,
    });
    await until(() => !!blocked(harness.core, delegate.id));
    const before = harness.core.tasks.find((task) => task.id === delegate.id)!;
    expect(before.dispatched).not.toBe(true);
    expect(before.changeSet?.worktree).toBeTruthy();
    expect(before.changeSet?.resultCommit).toBeUndefined();
    expect(harness.adapters.claude.sessions).toHaveLength(0);

    const other = await harness.core.spawn(harness.core.main.id, {
      engine: "antigravity",
      prompt: "Use the available native slot",
    });
    await until(
      () =>
        harness.core.tasks.find((task) => task.id === other.id)?.state ===
        "completed",
    );
    expect(harness.adapters.claude.attempts).toHaveLength(1);
    expect(harness.core.tasks.find((task) => task.id === delegate.id)?.state).toBe(
      "waiting",
    );

    harness.adapters.claude.authenticated = true;
    await harness.core.completeLogin("claude");
    await until(
      () =>
        harness.core.tasks.find((task) => task.id === delegate.id)?.state ===
        "completed",
    );
    const after = harness.core.tasks.find((task) => task.id === delegate.id)!;
    expect(harness.adapters.claude.attempts).toHaveLength(2);
    expect(harness.adapters.claude.attempts[1]!.cwd).toBe(
      harness.adapters.claude.attempts[0]!.cwd,
    );
    expect(after.changeSet?.id).toBe(before.changeSet?.id);
    expect(after.changeSet?.worktree).toBe(before.changeSet?.worktree);
    expect(harness.adapters.claude.sessions).toHaveLength(1);
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(1);
    await harness.core.completeLogin("claude");
    await Bun.sleep(30);
    expect(harness.adapters.claude.attempts).toHaveLength(2);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("an authentication error after a delegate turn was dispatched never replays model actions after login", async () => {
  const harness = await setup();
  try {
    harness.adapters.claude.authenticated = true;
    harness.adapters.claude.failDuringTurn = true;
    const delegate = await harness.core.spawn(harness.core.main.id, {
      engine: "claude",
      prompt: "A turn may already have produced effects",
    });
    await until(
      () =>
        harness.core.tasks.find((task) => task.id === delegate.id)?.state ===
        "failed",
    );
    const task = harness.core.tasks.find(
      (candidate) => candidate.id === delegate.id,
    )!;
    expect(task.dispatched).toBe(true);
    expect(task.awaitingAuthentication).not.toBe(true);
    expect(
      harness.core.loginRequests.some((request) => request.engine === "claude"),
    ).toBe(true);
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(1);
    await harness.core.completeLogin("claude");
    await Bun.sleep(30);
    expect(
      harness.core.tasks.find((candidate) => candidate.id === delegate.id)?.state,
    ).toBe("failed");
    expect(harness.adapters.claude.attempts).toHaveLength(1);
    expect(harness.adapters.claude.sessions[0]!.prompts).toHaveLength(1);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("shutdown and resume preserve a delegate awaiting login without opening or redispatching it", async () => {
  const harness = await setup();
  let resumed: LocalCoordinator | undefined;
  try {
    const catalogue = (id: string) => JSON.stringify([{ id, name: id, isDefault: true, efforts: [] }]);
    harness.core.store.setPreference("desktop:models:claude", catalogue("claude-4-1-sonnet"));
    const delegate = await harness.core.spawn(harness.core.main.id, {
      engine: "claude",
      prompt: "Continue after a later native login",
      editing: true,
    });
    const explicit = await harness.core.spawn(harness.core.main.id, {
      name: "Lia",
      engine: "claude",
      model: "claude-4-1-sonnet",
      effort: "high",
      prompt: "Keep the explicit settings through login",
    });
    await until(() => !!blocked(harness.core, delegate.id));
    await until(() => !!blocked(harness.core, explicit.id));
    const worktree = harness.core.tasks.find((task) => task.id === delegate.id)!
      .changeSet!.worktree;
    const conversationId = harness.core.conversation.id;
    await harness.core.shutdown();
    resumed = createCoordinator(
      new Store(harness.path),
      harness.workspace,
      harness.adapters,
      { resumeId: conversationId },
    );
    const restored = resumed.tasks.find((task) => task.id === delegate.id)!;
    expect(restored.state).toBe("waiting");
    expect(restored.awaitingAuthentication).toBe(true);
    expect(restored.dispatched).not.toBe(true);
    expect(restored.model).toBeUndefined();
    expect(restored.changeSet?.worktree).toBe(worktree);
    expect(resumed.tasks.find(({ id }) => id === explicit.id)).toMatchObject({
      name: "Lia", engine: "claude", model: "claude-4-1-sonnet", effort: "high",
    });
    expect(resumed.loginRequests.map((request) => request.engine)).toEqual([
      "claude",
    ]);
    await Bun.sleep(30);
    expect(harness.adapters.claude.attempts).toHaveLength(2);

    resumed.store.setPreference("desktop:models:claude", catalogue("claude-4-2-sonnet"));
    harness.adapters.claude.authenticated = true;
    await resumed.completeLogin("claude");
    await until(
      () =>
        resumed!.tasks.find((task) => task.id === delegate.id)?.state ===
        "completed",
    );
    const automaticRun = harness.adapters.claude.sessions.find(({ options }) => options.actorId === delegate.id)!;
    expect(automaticRun.options).toMatchObject({ cwd: worktree, model: "claude-4-2-sonnet", effort: undefined });
    expect(automaticRun.prompts).toHaveLength(1);
    await until(() => resumed!.tasks.find(({ id }) => id === explicit.id)?.state === "completed");
    const explicitRun = harness.adapters.claude.sessions.find(({ options }) => options.actorId === explicit.id)!;
    expect(explicitRun.options).toMatchObject({ model: "claude-4-1-sonnet", effort: "high" });
    expect(explicitRun.prompts).toHaveLength(1);
  } finally {
    await resumed?.shutdown();
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a delegate cancelled while awaiting login stays cancelled when the account becomes available", async () => {
  const harness = await setup();
  try {
    const delegate = await harness.core.spawn(harness.core.main.id, {
      engine: "claude",
      prompt: "The user can cancel this waiting task",
    });
    await until(() => !!blocked(harness.core, delegate.id));
    await harness.core.interruptTask(delegate.id);
    expect(() => harness.core.actor(delegate.id)).toThrow();
    expect(harness.core.loginRequests).toHaveLength(0);
    expect(harness.core.tasks.find((task) => task.id === delegate.id)?.state).toBe(
      "cancelled",
    );
    harness.adapters.claude.authenticated = true;
    await harness.core.completeLogin("claude");
    await Bun.sleep(30);
    expect(harness.core.tasks.find((task) => task.id === delegate.id)?.state).toBe(
      "cancelled",
    );
    expect(harness.adapters.claude.sessions).toHaveLength(0);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
