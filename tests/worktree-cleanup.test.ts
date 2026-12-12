import { test, expect } from "bun:test";
import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture, run } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createChangeSet } from "../src/adapters/workspace/changes";
import { cleanWorktrees, worktreeUsage, WORKTREE_MAX_AGE_DAYS } from "../src/adapters/workspace/cleanup";
import { Store } from "../src/adapters/storage/store";
import type { Task, TaskState } from "../src/domain/types";

const DAY = 86_400_000;
const exists = (path: string) => stat(path).then(() => true, () => false);

async function setup() {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const trees = join(sandbox.directory, "trees");
  const root = (await loadWorkspace(sandbox.repo)).folders[0]!;
  let taskSequence = 0;
  async function add(state: TaskState, options: { status?: "pending" | "applied"; patch?: string; ageDays?: number; repo?: typeof root } = {}) {
    const change = await createChangeSet(options.repo ?? root, trees);
    const modifiedAt = new Date(Date.now() - (options.ageDays ?? 0) * DAY);
    await utimes(change.worktree, modifiedAt, modifiedAt);
    store.saveTask({
      id: `t${taskSequence++}`,
      conversationId: "c",
      state,
      createdAt: modifiedAt.toISOString(),
      updatedAt: modifiedAt.toISOString(),
      completedAt: modifiedAt.toISOString(),
      changeSet: { ...change, status: options.status ?? "pending", patch: options.patch ?? "diff" },
    } as Task);
    return change.worktree;
  }
  return { f: sandbox, store, trees, add, clean: () => cleanWorktrees(trees, store), done: () => { store.db.close(); return sandbox.cleanup(); } };
}

test("removes applied, empty and old finished worktrees; keeps active and fresh unreviewed ones", async () => {
  const harness = await setup();
  try {
    const applied = await harness.add("completed", { status: "applied" });
    const empty = await harness.add("failed", { patch: "" });
    const old = await harness.add("cancelled", { ageDays: WORKTREE_MAX_AGE_DAYS + 1 });
    const active = await harness.add("running", { status: "applied", ageDays: 30 });
    const queued = await harness.add("queued", { patch: "", ageDays: 30 });
    const fresh = await harness.add("completed");
    expect(await harness.clean()).toBe(3);
    for (const gone of [applied, empty, old]) expect(await exists(gone)).toBe(false);
    for (const kept of [active, queued, fresh]) expect(await exists(kept)).toBe(true);
    const listed = await run(["git", "worktree", "list", "--porcelain"], harness.f.repo);
    expect(listed).not.toContain(applied);
    expect(listed).toContain(fresh);
  } finally {
    await harness.done();
  }
});

test("finished worktrees kept for review lose their tagged build caches; running ones keep them", async () => {
  const harness = await setup();
  try {
    const addBuildOutput = async (worktree: string) => {
      const cache = join(worktree, "desktop/native/target");
      const untagged = join(worktree, "desktop/native/src");
      await mkdir(join(cache, "debug"), { recursive: true });
      await mkdir(untagged, { recursive: true });
      await writeFile(join(cache, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
      await writeFile(join(untagged, "CACHEDIR.TAG"), "not a cache tag\n");
      return { cache, untagged };
    };
    const finished = await addBuildOutput(await harness.add("completed"));
    const running = await addBuildOutput(await harness.add("running"));
    expect(await harness.clean()).toBe(0);
    expect(await exists(finished.cache)).toBe(false);
    expect(await exists(finished.untagged)).toBe(true);
    expect(await exists(running.cache)).toBe(true);
  } finally {
    await harness.done();
  }
});

test("however many there are, fresh unreviewed and active worktrees stay; only old finished ones go", async () => {
  const harness = await setup();
  try {
    const kept = [await harness.add("running", { ageDays: 40 })];
    for (let i = 0; i < 27; i++) kept.push(await harness.add("completed", { ageDays: 1 + i / 100 }));
    const gone = await harness.add("completed", { ageDays: 40 });
    expect(await harness.clean()).toBe(1);
    expect(await exists(gone)).toBe(false);
    for (const dir of kept) expect(await exists(dir)).toBe(true);
  } finally {
    await harness.done();
  }
});

test("orphan directories go only after the age limit, and usage counts what is on disk", async () => {
  const harness = await setup();
  try {
    const fresh = join(harness.trees, "orphan-new");
    const stale = join(harness.trees, "orphan-old");
    await mkdir(fresh, { recursive: true });
    await mkdir(stale);
    const modifiedAt = new Date(Date.now() - (WORKTREE_MAX_AGE_DAYS + 1) * DAY);
    await utimes(stale, modifiedAt, modifiedAt);
    expect((await worktreeUsage(harness.trees)).count).toBe(2);
    expect(await harness.clean()).toBe(1);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(stale)).toBe(false);
    expect((await worktreeUsage(harness.trees)).count).toBe(1);
  } finally {
    await harness.done();
  }
});
