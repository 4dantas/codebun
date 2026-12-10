import { expect, test } from "bun:test";
import { join } from "node:path";
import type { ChangeIntegration } from "../src/ports/change-integration";
import { Coordinator } from "../src/application/coordinator";
import type { ChangeSet } from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { fakeAdapters, fixture } from "./helpers";

test("Coordinator runs turns and incorporates only the reviewed revision through its ports", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const store = new Store(join(sandbox.directory, "state/db"));
  const root = {
    id: "root",
    path: sandbox.directory,
    name: "Fixture",
    available: true,
  };
  const change: ChangeSet = {
    id: "change",
    repository: sandbox.directory,
    originRoot: root.path,
    worktree: sandbox.directory,
    executionRoot: root.path,
    baseline: "baseline",
    status: "pending",
  };
  const checkpoint = {
    ref: "checkpoint-1",
    number: 1,
    commit: "snapshot",
    createdAt: "",
  };
  const calls: string[] = [];
  const changes: ChangeIntegration = {
    repositoryOf: async (path) => {
      calls.push(`resolve:${path}`);
      return path;
    },
    prepare: async (folder) => {
      calls.push(`prepare:${folder.id}`);
      return change;
    },
    finish: async (changeSet) => {
      calls.push(`finish:${changeSet.id}`);
      return { ...changeSet, resultCommit: "reviewed" };
    },
    apply: async (changeSet, revision, operationId) => {
      calls.push(`apply:${changeSet.id}:${revision}:${operationId}`);
      return { ...changeSet, status: "applied" };
    },
    workingDiff: async () => "",
    status: async () => "",
    createCheckpoint: async (_repository, session) => {
      calls.push(`checkpoint:${session}`);
      return checkpoint;
    },
    listCheckpoints: async () => [checkpoint],
    reviewCheckpoint: async (_repository, _session, ref) => ref,
    restoreCheckpoint: async (_repository, session, ref) => {
      calls.push(`restore:${session}:${ref}`);
      return { status: "applied", backup: checkpoint };
    },
    cleanWorktrees: async () => 0,
    worktreeUsage: async () => ({ count: 0, bytes: 0 }),
  };
  const tool = (name: string) => ({
    prepare: async () => {
      calls.push(name);
    },
  });
  const core = new Coordinator(
    store,
    {
      id: "workspace",
      activeRootId: root.id,
      name: root.name,
      folders: [root],
    },
    adapters,
    {
      engineProfiles: {
        codex: { name: "Codex", capabilities: { edits: true } },
        claude: { name: "Claude Code", capabilities: { edits: true } },
        antigravity: { name: "Antigravity", capabilities: { edits: true } },
        cursor: { name: "Cursor", capabilities: { edits: true } },
      },
      sessionReaders: {
        activeManagedMcps: async () => ({}),
        activeManagedSkills: async () => [],
        inheritedInstructions: async () => "",
        loadMcpSources: async () => ({}),
        memoryContext: () => "",
      },
      readReviewGuide: async () => undefined,
      proposeMemory: async () => "",
      changes,
      sessionTools: [tool("rtk"), tool("browser"), tool("codegraph")],
    },
  );
  try {
    core.setReviewDeliveries(false);
    const principalId = core.main.id;
    const task = await core.spawn(principalId, {
      engine: "claude",
      editing: true,
      prompt: "Edit",
    });
    expect((await core.waitTask(principalId, task.id)).state).toBe("completed");
    expect(calls).toContain(`resolve:${root.path}`);
    expect(calls).toContain("prepare:root");
    expect(calls).toContain("finish:change");
    expect(calls).toContain("rtk");
    expect(calls).toContain("browser");
    expect(calls).toContain("codegraph");
    await expect(core.apply(principalId, task.id, "reviewed")).rejects.toThrow();
    const reviewed = core.review(principalId, task.id);
    await expect(core.apply(principalId, task.id, "stale")).rejects.toThrow();
    expect(calls.some((call) => call.startsWith("apply:"))).toBe(false);
    expect((await core.apply(principalId, task.id, reviewed.revision)).status).toBe(
      "applied",
    );
    expect(calls).toContain(`apply:change:reviewed:${task.id}:reviewed`);

    expect(await core.send("Principal work")).toBe(true);
    expect(calls).toContain(`checkpoint:${core.conversation.id}`);
    expect(await core.listCheckpoints()).toEqual([checkpoint]);
    expect(await core.reviewCheckpoint(root.path, checkpoint.ref)).toBe(
      checkpoint.ref,
    );
    expect(await core.restoreCheckpoint(checkpoint.ref)).toEqual({
      status: "applied",
      backup: checkpoint,
    });
    expect(calls).toContain(
      `restore:${core.conversation.id}:${checkpoint.ref}`,
    );
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
