import { expect, test } from "bun:test";
import { mkdir, writeFile, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { createCoordinator } from "../src/composition/local-coordinator";
import { loadWorkspace } from "../src/adapters/workspace/load";
import {
  approveRecipe,
  approvedRecipe,
  previewRecipe,
} from "../src/adapters/workspace/project-recipe";
import { exhaustedLimit } from "../src/application/goal-verification";
import { startGoal } from "../src/domain/goal";
import {
  verificationChecks,
  classifyOutcome,
} from "../src/domain/models/outcomes";
import { fakeAdapters, fixture, until } from "./helpers";

async function environment() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, workspace, adapters);
  const directory = join(sandbox.repo, ".codebun");
  await mkdir(directory);
  const recipe = join(directory, "recipe.json");
  const close = async () => {
    await core.shutdown();
    await sandbox.cleanup();
  };
  return { ...sandbox, core, store, adapters, directory, recipe, close };
}

test("a rerun replaces the identical check, never an unrelated failure or a pre-edit run", () => {
  const commands = [
    "bun test old",
    "edit",
    "bun run lint",
    "bun test",
    "bun run lint",
    "bun run build",
  ];
  const checks = verificationChecks(
    commands.map((target, index) => ({
      id: String(index),
      target,
      kind: target === "edit" ? "edit" : "run",
      state: index === 2 || index === 3 ? "failed" : "completed",
    })),
  );
  expect(checks.map((check) => [check.kind, check.passed])).toEqual([
    ["test", false],
    ["lint", true],
    ["build", true],
  ]);
});

test("project activation pins exact recipe contents and rejects replacement and symlinks", async () => {
  const sandbox = await environment();
  try {
    const { store, repo, recipe } = sandbox;
    await writeFile(
      recipe,
      '{"files":["main.txt"],"verify":[["echo","  preserve spaces  "]]}',
    );
    const draft = previewRecipe(store, repo)!;
    expect(approvedRecipe(store, repo)).toBeUndefined();
    approveRecipe(store, repo, draft.fingerprint);
    expect(approvedRecipe(store, repo)?.files).toEqual(["main.txt"]);
    expect(approvedRecipe(store, repo)?.verify).toEqual([
      ["echo", "  preserve spaces  "],
    ]);
    await writeFile(recipe, '{"prepare":[["echo","changed"]]}');
    expect(previewRecipe(store, repo)).toMatchObject({
      enabled: false,
      changed: true,
    });
    expect(() => approvedRecipe(store, repo)).toThrow();
    expect(() => approveRecipe(store, repo, draft.fingerprint)).toThrow();
    await writeFile(recipe, "not a recipe");
    expect(previewRecipe(store, repo)).toMatchObject({
      fingerprint: "",
      enabled: false,
      changed: true,
    });
    approveRecipe(store, repo, "");
    expect(approvedRecipe(store, repo)).toBeUndefined();
    await unlink(recipe);
    await symlink(join(repo, "main.txt"), recipe);
    expect(previewRecipe(store, repo)?.fingerprint).toBe("");
  } finally {
    await sandbox.close();
  }
});

test("a Goal refuses false evidence, then completes only after a real local check passes", async () => {
  const sandbox = await environment();
  try {
    const { store, repo, core, recipe } = sandbox;
    await writeFile(
      recipe,
      JSON.stringify({
        goal: {
          maxAttempts: 2,
          checks: [["git", "diff", "--quiet", "--", "main.txt"]],
        },
      }),
    );
    approveRecipe(store, repo, previewRecipe(store, repo)!.fingerprint);
    await core.configure({ mode: "goal" });
    core.conversation.goal = startGoal("Clean main", new Date());
    await writeFile(join(repo, "main.txt"), "dirty");
    expect(() =>
      core.updateGoal(core.main.id, "complete", "looks good"),
    ).toThrow();
    await expect(
      core.verifyAndCompleteGoal(core.main.id, "looks good"),
    ).rejects.toThrow();
    expect(core.goalStatus()).toMatchObject({
      status: "active",
      attempts: 1,
      checks: [{ passed: false }],
    });
    await writeFile(join(repo, "main.txt"), "first\nsecond\nthird\n");
    await core.verifyAndCompleteGoal(core.main.id, "git diff checked");
    expect(store.conversation(core.conversation.id)?.goal).toMatchObject({
      status: "complete",
      attempts: 2,
      checks: [{ passed: true }],
    });
  } finally {
    await sandbox.close();
  }
});

test.each(["stopMain", "removeGoal", "clearGoalForNew", "shutdown", "blocked", "steps"] as const)(
  "%s cancels outstanding checks when the verified Goal is superseded",
  async (action) => {
    const sandbox = await environment();
    const release = Promise.withResolvers<void>();
    try {
      const { core, store, repo, recipe } = sandbox;
      await writeFile(recipe, JSON.stringify({ goal: { checks: [["git", "status"]] } }));
      approveRecipe(store, repo, previewRecipe(store, repo)!.fingerprint);
      await core.configure({ mode: "goal" });
      core.conversation.goal = startGoal("Check the project", new Date());
      const started = Promise.withResolvers<AbortSignal>();
      core.changes.verifyGoal = async (_root, _commands, signal) => {
        started.resolve(signal);
        await release.promise;
        return [];
      };
      const checking = core.verifyAndCompleteGoal(core.main.id, "tested");
      const signal = await started.promise;
      if (action === "blocked") core.updateGoal(core.main.id, "blocked", "Missing input");
      else if (action === "steps") core.updateGoalSteps(core.main.id, [{ title: "Review", status: "pending" }]);
      else await core[action]();
      release.resolve();
      await expect(checking).rejects.toThrow();
      expect(signal.aborted).toBe(true);
      expect(core.goalStatus()?.status).not.toBe("complete");
    } finally {
      release.resolve();
      await sandbox.close();
    }
  },
);

test("Goal budgets stop at the boundary of every configured unit", () => {
  const goal = {
    ...startGoal("Limits", new Date(0)),
    tokens: 100,
    attempts: 2,
    costUsd: 1,
    turns: 3,
  };
  for (const [key, limit] of Object.entries({
    maxTokens: 100,
    maxAttempts: 2,
    maxCostUsd: 1,
    maxTurns: 3,
    maxMinutes: 1,
  })) {
    expect(exhaustedLimit({ ...goal, budget: { [key]: limit } }, 60_000)).toBe(
      key,
    );
    expect(
      exhaustedLimit({ ...goal, budget: { [key]: limit + 1 } }, 60_000),
    ).toBeUndefined();
  }
  for (const startedAt of ["", "not a date"])
    expect(
      exhaustedLimit({ ...goal, startedAt, budget: { maxMinutes: 1 } }, 0),
    ).toBe("maxMinutes");
});

test("a report survives its worktree and a failing finish check overrides a passing test", async () => {
  const sandbox = await environment();
  try {
    const { core, directory } = sandbox;
    await writeFile(
      join(directory, "actions.json"),
      JSON.stringify({
        actions: {
          check: {
            command:
              'echo failure > "$CODEBUN_EVIDENCE_DIR/report.log"; exit 1',
          },
        },
        runOnFinish: ["check"],
      }),
    );
    const root = core.conversation.workspace.folders[0]!;
    const change = await core.changes.prepare(root);
    await writeFile(join(change.worktree, "new.txt"), "ready");
    const finished = await core.changes.finish(change);
    expect(await Bun.file(finished.evidence![0]!).text()).toBe("failure\n");
    expect(finished.patch).not.toContain("report.log");
    const task = await core.spawn(core.main.id, {
      prompt: "test",
      engine: "codex",
    });
    await core.waitTask(core.main.id, task.id);
    const verdict = classifyOutcome({
      task: {
        ...task,
        state: "completed",
        editing: true,
        result: "done",
        changeSet: finished,
      },
      tools: [
        { id: "ok", target: "bun test", state: "completed", kind: "run" },
      ],
      now: new Date().toISOString(),
    });
    expect(verdict.verdict).toBe("failure");
    expect(verdict.checks?.map((check) => check.passed)).toEqual([true, false]);
  } finally {
    await sandbox.close();
  }
});

test("incremental review isolates new edits without dropping the full diff", async () => {
  const sandbox = await environment();
  try {
    await writeFile(join(sandbox.repo, "a.txt"), "one\n");
    const first = await sandbox.core.changes.reviewChanges!(sandbox.repo);
    await writeFile(join(sandbox.repo, "b.txt"), "two\n");
    const second = await sandbox.core.changes.reviewChanges!(
      sandbox.repo,
      undefined,
      first.revision,
    );
    expect(second.diff).toContain("a.txt");
    expect(second.delta).toContain("b.txt");
    expect(second.delta).not.toContain("a.txt");
  } finally {
    await sandbox.close();
  }
});

test("a dependent task waits, then records its execution history", async () => {
  const sandbox = await environment();
  try {
    const { core, adapters } = sandbox;
    adapters.codex.hold = true;
    const first = await core.spawn(core.main.id, {
      prompt: "first",
      engine: "codex",
    });
    const second = await core.spawn(core.main.id, {
      prompt: "second",
      priority: "high",
      engine: "claude",
      dependsOn: [first.id],
    });
    await until(() => !!adapters.codex.sessions[0]?.wait);
    expect(core.taskList.get(second.id)?.state).toBe("queued");
    adapters.codex.sessions[0]!.wait!.resolve({
      text: "ready",
      status: "completed",
    });
    const finished = await core.waitTask(core.main.id, second.id);
    expect(finished.history?.map((event) => event.state)).toEqual([
      "queued",
      "starting",
      "running",
      "completed",
    ]);
    expect(
      core.store
        .tasks(core.conversation.id)
        .find((task) => task.id === second.id)?.history,
    ).toEqual(finished.history);
  } finally {
    await sandbox.close();
  }
});

test("applied dependencies follow replacements and recheck them when a queued task starts", async () => {
  const sandbox = await environment();
  try {
    const { core, adapters } = sandbox;
    core.setReviewDeliveries(false);
    const principalId = core.main.id;
    const original = await core.spawn(principalId, { prompt: "Original attempt" });
    await core.waitTask(principalId, original.id);

    adapters.claude.hold = true;
    const replacement = await core.spawn(
      principalId,
      { prompt: "Replace the original", engine: "claude", editing: true },
      { escalatedFrom: original.id },
    );
    core.saveTask({ ...core.taskList.get(original.id)!, escalatedTo: replacement.id });
    await until(() => !!adapters.claude.sessions[0]?.wait);
    const editor = adapters.claude.sessions[0]!;
    await writeFile(join(editor.options.cwd, "replacement.txt"), "implemented\n");
    editor.wait!.resolve({ status: "completed", text: "Added replacement.txt" });
    await core.waitTask(principalId, replacement.id);
    const dependentRequest = {
      prompt: "Read the replacement",
      engine: "opencode" as const,
      requiresApplied: [original.id, original.id],
    };
    await expect(core.spawn(principalId, dependentRequest)).rejects.toThrow(replacement.id);
    const review = core.review(principalId, replacement.id);
    expect((await core.apply(principalId, replacement.id, review.revision)).status).toBe("applied");

    core.canStartTask = (task) => task.prompt !== dependentRequest.prompt;
    const queued = await core.spawn(principalId, dependentRequest);
    expect(queued.state).toBe("queued");
    expect(queued.requiresApplied).toEqual([original.id]);

    const retry = await core.spawn(principalId, {
      prompt: "Retry the replacement",
      engine: "claude",
      editing: true,
      retryOf: replacement.id,
    });
    await until(() => !!adapters.claude.sessions[1]?.wait);
    core.canStartTask = undefined;
    await core.startQueuedTasks();
    const finished = await core.waitTask(principalId, queued.id, 0);
    expect(finished.state).toBe("cancelled");
    expect(finished.error).toContain(retry.id);
    expect(adapters.opencode.sessions).toHaveLength(0);
  } finally {
    await sandbox.close();
  }
});

test("a retry can build on the applied original without blocking itself or future readers", async () => {
  const { appliedDependencyError } = await import("../src/application/task-dependencies");
  const original = { id: "first", rootId: "project", changeSet: { status: "applied" } } as import("../src/domain/types").Task;
  const retry = { ...original, id: "second", retryOf: original.id, editing: true, state: "queued" as const, changeSet: undefined, requiresApplied: [original.id] };
  expect(appliedDependencyError([original, retry], retry)).toBeUndefined();
  const reader = { ...retry, id: "reader" };
  expect(appliedDependencyError([original, retry], reader)).toContain(retry.id);
  expect(appliedDependencyError([original, { ...retry, state: "failed" }], reader)).toBeUndefined();
  expect(appliedDependencyError([original, { ...retry, editing: false }], reader)).toBeUndefined();
});
