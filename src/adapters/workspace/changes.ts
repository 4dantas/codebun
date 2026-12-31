import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { checkKind } from "../../domain/models/outcomes";
import { patchStats } from "../../application/best-of-n";
import type { ChangeIntegration } from "../../ports/change-integration";
import { checkIntegration } from "./integration-checks";
import { approvedRecipe } from "./project-recipe";
import type { Preferences, OperationJournal } from "../../ports/persistence";
import { git, run } from "../process/process";
import type { ChangeSet, RootFolder } from "../../domain/types";
import { t } from "../../i18n/core";
import { cleanWorktrees, worktreeUsage, type WorktreeOwners } from "./cleanup";
import { createCheckpoint, listCheckpoints, reviewCheckpoint, restoreCheckpoint } from "./git-checkpoints";
import { commitIdentity, diffWithoutExternalDrivers, gitText, snapshot } from "./git-snapshot";
import { applyTree, serializeRepositoryOperation } from "./git-tree-application";
import { repositoryOf } from "./load";
import { maxCheckOutput, runFinish, setupNewWorktree } from "./worktree-actions";

export type { Checkpoint, CheckpointRestore } from "../../ports/change-integration";
export { checkpointFileRounds, createCheckpoint, listCheckpoints, readCheckpointFile, reviewCheckpoint, restoreCheckpoint } from "./git-checkpoints";
export { snapshot } from "./git-snapshot";

export async function createChangeSet(
  root: RootFolder,
  directory: string,
  { runActions = true } = {},
): Promise<ChangeSet> {
  if (!root.repository) throw new Error(t("changes.needsCommit"));
  const started = performance.now();
  const baseline = await snapshot(root.repository);
  const id = randomUUID();
  const worktree = join(directory, id);
  await mkdir(dirname(worktree), { recursive: true, mode: 0o700 });
  await git(root.repository, [
    ...(runActions ? [] : ["-c", "core.hooksPath=/dev/null"]),
    "worktree",
    "add",
    "--detach",
    worktree,
    baseline,
  ]);
  const executionRoot = join(worktree, relative(root.repository, root.path));
  const setupLog = runActions ? await setupNewWorktree(worktree, executionRoot, root.repository) : undefined;
  return {
    id,
    repository: root.repository,
    originRoot: root.path,
    worktree,
    executionRoot,
    baseline,
    preparationMs: Math.round(performance.now() - started),
    status: "pending",
    ...(setupLog === undefined ? {} : { setupLog }),
  };
}

export async function finishChangeSet(
  change: ChangeSet,
  { runActions = true } = {},
): Promise<ChangeSet> {
  const resultCommit = await snapshot(change.worktree);
  const patch = await gitText(change.worktree, [
    "diff",
    "--binary",
    change.baseline,
    resultCommit,
  ]);
  await git(change.repository, [
    "update-ref",
    `refs/codebun/changes/${change.id}/result`,
    resultCommit,
  ]);
  return {
    ...change,
    resultCommit,
    patch,
    ...patchStats(patch),
    ...(runActions ? await runFinish(change) : { worktreeFinishLog: undefined, didWorktreeFinishFail: undefined, finishChecks: undefined, evidence: undefined }),
  };
}
type CandidateCheck = (tree: string) => Promise<void>;

export function incorporate(
  change: ChangeSet,
  store: OperationJournal,
  operationId: string,
  verifyCandidate?: CandidateCheck,
): Promise<ChangeSet> {
  return serializeRepositoryOperation(change.repository, () =>
    incorporateWithRepositoryLock(change, store, operationId, verifyCandidate),
  );
}
async function incorporateWithRepositoryLock(
  change: ChangeSet,
  store: OperationJournal,
  operationId: string,
  verifyCandidate?: CandidateCheck,
): Promise<ChangeSet> {
  const previousOperation = store.operation(operationId);
  if (previousOperation) {
    if (previousOperation.status === "applied")
      return {
        ...change,
        status: "applied",
        error: undefined,
        conflicts: undefined,
      };
    throw new Error(t("changes.alreadyStarted"));
  }
  if (!change.resultCommit) throw new Error(t("changes.finishDiff"));
  const current = await snapshot(change.repository);
  const currentTree = await gitText(change.repository, [
    "rev-parse",
    `${current}^{tree}`,
  ]);
  const resultTree = await gitText(change.repository, [
    "rev-parse",
    `${change.resultCommit}^{tree}`,
  ]);
  try {
    const merge = await mergeDelegateTree(change, currentTree, resultTree);
    if (merge.timedOut) throw new Error("Git merge-tree: timed out");
    const [mergeOutput, diagnostic, code] = [merge.stdout.toString(), merge.stderr, merge.code];
    const [mergedTree, ...conflictDetails] = mergeOutput.split("\0");
    if (code === 1) {
      const endOfPaths = conflictDetails.indexOf("");
      const conflicts = conflictDetails.slice(0, endOfPaths < 0 ? undefined : endOfPaths);
      return {
        ...change,
        status: "conflict",
        conflicts,
        error: t("changes.bothSides", { files: conflicts.join(", ") }),
      };
    }
    if (code !== 0) throw new Error(t("changes.mergeTree", { diagnostic }));
    try {
      await verifyCandidate?.(mergedTree!.trim());
    } catch (error) {
      return { ...change, status: "pending", conflicts: undefined, error: String(error) };
    }
    return {
      ...change,
      error: undefined,
      conflicts: undefined,
      ...(await applyTree(
        { repository: change.repository, currentRevision: currentTree, targetTree: mergedTree!.trim() },
        { store, operationId, metadata: { changeId: change.id } },
      )),
    };
  } catch (error) {
    store.saveOperation(operationId, {
      ...(store.operation(operationId) || {}),
      status: "unknown",
      error: String(error),
    });
    return { ...change, status: "unknown", error: String(error) };
  }
}
async function mergeDelegateTree(change: ChangeSet, currentTree: string, resultTree: string) {
  const workspaceCommit = await gitText(
    change.repository,
    [
      "commit-tree",
      currentTree,
      "-p",
      change.baseline,
      "-m",
      "CodeBun current state",
    ],
    commitIdentity,
  );
  const delegateCommit = await gitText(
    change.repository,
    [
      "commit-tree",
      resultTree,
      "-p",
      change.baseline,
      "-m",
      "CodeBun delegate result",
    ],
    commitIdentity,
  );
  return run(
    ["git", "-C", change.repository, "merge-tree", "--write-tree", "--name-only", "-z", workspaceCommit, delegateCommit],
    { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 120_000 },
  );
}

const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
async function reviewChanges(repository: string, base?: string, previous?: string) {
  const current = await snapshot(repository);
  const from = base ?? (await git(repository, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
    (output) => output.toString().trim(),
    () => emptyTree,
  ));
  const diff = await diffWithoutExternalDrivers(repository, from, current);
  const delta = previous && /^[a-f0-9]{40,64}$/.test(previous)
    ? await diffWithoutExternalDrivers(repository, previous, current).catch(() => undefined)
    : undefined;
  return { diff, revision: current, delta };
}

async function workingDiff(repository: string, base?: string) {
  return (await reviewChanges(repository, base)).diff;
}

export function gitChangeIntegration(directory: string, journal: OperationJournal & WorktreeOwners, preferences?: Preferences): ChangeIntegration {
  return {
    repositoryOf,
    recipe: root => preferences && approvedRecipe(preferences, root),
    async verifyGoal(root, commands, signal) {
      const checks: NonNullable<ChangeSet["finishChecks"]> = [];
      for (const command of commands) {
        signal.throwIfAborted();
        const finished = await run(command, { cwd: root, signal, timeoutMs: 600_000, keep: "tail", maxOutput: maxCheckOutput });
        const label = command.join(" ");
        checks.push({
          kind: checkKind(label), command: label, origin: "project", passed: finished.code === 0 && !finished.timedOut,
          output: (finished.stdout + "\n" + finished.stderr).trim().slice(-maxCheckOutput),
        });
      }
      return checks;
    },
    prepare: (root, options) => createChangeSet(root, directory, options),
    finish: finishChangeSet,
    apply: async (change, expectedRevision, operationId, policy) => {
      if (change.resultCommit !== expectedRevision) throw new Error(t("core.reviewBeforeApply"));
      return incorporate(change, journal, operationId, async tree => {
        await policy?.verifyEligibility();
        if (preferences) await checkIntegration(change, tree, preferences, policy);
        await policy?.verifyEligibility();
      });
    },
    workingDiff, reviewChanges,
    status: async (repository) => (await git(repository, ["status", "--short"])).toString(),
    createCheckpoint,
    listCheckpoints,
    reviewCheckpoint,
    restoreCheckpoint: (repository, conversationId, ref, operationId) =>
      restoreCheckpoint({ repository, conversationId, ref, store: journal, operationId }),
    cleanWorktrees: () => cleanWorktrees(directory, journal),
    worktreeUsage: () => worktreeUsage(directory),
  };
}
