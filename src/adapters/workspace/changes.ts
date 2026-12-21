import { mkdir, readdir, stat } from "node:fs/promises";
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
import { ACTIONS_FILE, readActions, type ProjectActions } from "./actions";
import { cleanWorktrees, worktreeUsage, type WorktreeOwners } from "./cleanup";
import { createCheckpoint, listCheckpoints, reviewCheckpoint, restoreCheckpoint } from "./git-checkpoints";
import { commitIdentity, diffWithoutExternalDrivers, gitText, snapshot } from "./git-snapshot";
import { applyTree, serializeRepositoryOperation } from "./git-tree-application";
import { repositoryOf } from "./load";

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

async function setupNewWorktree(worktree: string, executionRoot: string, repository: string) {
  try {
    return await runSetup(worktree, executionRoot, repository);
  } catch (setupError) {
    await git(repository, ["worktree", "remove", "--force", worktree]).catch(
      (cleanupError) => console.error(`Failed to remove worktree ${worktree}`, cleanupError),
    );
    await git(repository, ["worktree", "prune"]).catch(
      (cleanupError) => console.error(`Failed to prune worktrees in ${repository}`, cleanupError),
    );
    throw setupError;
  }
}

async function runWorktreeCommand(
  command: string[],
  cwd: string,
  worktree: string,
  repository: string,
  evidenceDirectory?: string,
) {
  try {
    const result = await run(command, {
      cwd,
      env: { CODEBUN_ORIGIN_ROOT: repository, CODEBUN_WORKTREE: worktree, ...(evidenceDirectory && { CODEBUN_EVIDENCE_DIR: evidenceDirectory }) },
      timeoutMs: 600_000,
      maxOutput: 1024 * 1024,
      keep: "tail",
    });
    return {
      code: result.code,
      failed: result.code !== 0 || result.timedOut,
      output: `${result.stdout}\n${result.stderr}${result.timedOut ? "\ntimed out" : ""}`.trim(),
    };
  } catch (error) {
    return { code: 127, failed: true, output: String(error) };
  }
}
const logEntry = (command: string, output: string) =>
  `$ ${command}${output ? `\n${output}` : ""}`;
async function runSetup(
  worktree: string,
  executionRoot: string,
  repository: string,
): Promise<string | undefined> {
  const log: string[] = [];
  const recentLog = () => log.join("\n").slice(-2000);
  const runSetupStep = async (label: string, displayCommand: string, command: string[], cwd: string) => {
    const { code, failed, output } = await runWorktreeCommand(command, cwd, worktree, repository);
    log.push(logEntry(displayCommand, output));
    if (failed)
      throw new Error(
        t("changes.setupFailed", { step: label, code, output: recentLog() }),
      );
  };
  const script = join(worktree, ".codebun", "worktree-setup");
  const scriptStat = await stat(script).catch(() => null);
  if (scriptStat?.isFile() && scriptStat.mode & 0o111)
    await runSetupStep(".codebun/worktree-setup", ".codebun/worktree-setup", [script], worktree);
  let projectActions: ProjectActions | undefined;
  try {
    projectActions = await readActions(executionRoot);
  } catch (error) {
    log.push(`${ACTIONS_FILE}: ${error instanceof Error ? error.message : error}`);
  }
  for (const { name, command } of projectActions?.runOnWorktreeCreate ?? [])
    await runSetupStep(`${ACTIONS_FILE}: ${name}`, command.join(" "), command, executionRoot);
  return log.length ? recentLog() : undefined;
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
const maxEvidenceFiles = 24;
const maxCheckOutput = 1600;

async function listEvidence(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && /\.(png|jpe?g|webp|gif|mp4|webm|txt|log|json|xml|pdf)$/i.test(entry.name))
    .slice(0, maxEvidenceFiles).map(entry => join(directory, entry.name));
}

async function runFinish(
  change: ChangeSet,
): Promise<Pick<ChangeSet, "worktreeFinishLog" | "didWorktreeFinishFail" | "finishChecks" | "evidence">> {
  const log: string[] = [];
  let didWorktreeFinishFail = false;
  const finishChecks: NonNullable<ChangeSet["finishChecks"]> = [];
  let evidence: string[] | undefined;
  try {
    const actions = (await readActions(change.executionRoot)).runOnFinish;
    const directory = join(dirname(change.worktree) + ".evidence", change.id);
    if (actions.length) await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const { command } of actions) {
      const { code, failed, output } = await runWorktreeCommand(command, change.executionRoot, change.worktree, change.repository, directory);
      finishChecks.push({ kind: checkKind(command.join(" ")), command: command.join(" "), origin: "project", passed: !failed, output: output.slice(-maxCheckOutput) });
      didWorktreeFinishFail ||= failed;
      log.push(logEntry(command.join(" "), failed ? `${output}\nexit code ${code}`.trim() : output));
    }
    if (actions.length) evidence = await listEvidence(directory);
  } catch (error) {
    didWorktreeFinishFail = true;
    log.push(`${ACTIONS_FILE}: ${error instanceof Error ? error.message : error}`);
  }
  return {
    finishChecks, evidence,
    worktreeFinishLog: log.length ? log.join("\n").slice(-4000) : undefined,
    didWorktreeFinishFail: didWorktreeFinishFail || undefined,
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
        change.repository,
        currentTree,
        mergedTree!.trim(),
        store,
        operationId,
        { changeId: change.id },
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
        policy?.verifyEligibility();
        if (preferences) await checkIntegration(change, tree, preferences, policy);
        policy?.verifyEligibility();
      });
    },
    workingDiff, reviewChanges,
    status: async (repository) => (await git(repository, ["status", "--short"])).toString(),
    createCheckpoint,
    listCheckpoints,
    reviewCheckpoint,
    restoreCheckpoint: (repository, conversationId, ref, operationId) =>
      restoreCheckpoint(repository, conversationId, ref, journal, operationId),
    cleanWorktrees: () => cleanWorktrees(directory, journal),
    worktreeUsage: () => worktreeUsage(directory),
  };
}
