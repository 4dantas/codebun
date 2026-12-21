import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ChangeSet } from "../../domain/types";
import { t } from "../../i18n/core";
import type { Preferences } from "../../ports/persistence";
import { git, run } from "../process/process";
import { commitIdentity, gitText, snapshot } from "./git-snapshot";
import { within } from "./load";
import { approvedRecipe } from "./project-recipe";

const commandTimeoutMs = 600_000;
const maxOutputBytes = 1600;
const disabledHooks = ["-c", "core.hooksPath=/dev/null"];

export async function checkIntegration(
  change: ChangeSet,
  tree: string,
  preferences: Preferences,
  policy?: { remotePrincipal: boolean; signal?: AbortSignal },
) {
  const recipe = approvedRecipe(preferences, change.originRoot);
  if (!recipe?.integration?.length) return;
  if (policy?.remotePrincipal) throw new Error(t("execution.localIntegration"));
  const timeout = AbortSignal.timeout(commandTimeoutMs);
  const signal = policy?.signal
    ? AbortSignal.any([policy.signal, timeout])
    : timeout;
  signal.throwIfAborted();
  const { repository } = change;
  const commit = await gitText(
    repository,
    ["commit-tree", tree, "-m", "CodeBun integration"],
    commitIdentity,
  );
  const directory = await mkdtemp(join(tmpdir(), "codebun-integration-"));
  const worktree = join(directory, "candidate");
  try {
    await git(repository, [
      ...disabledHooks,
      "worktree",
      "add",
      "--detach",
      worktree,
      commit,
    ]);
    const root = await realpath(
      join(worktree, relative(repository, change.originRoot)),
    );
    if (!within(root, await realpath(worktree)))
      throw new Error(t("changes.invalidPath"));
    for (const command of recipe.integration) {
      if (
        approvedRecipe(preferences, change.originRoot)?.fingerprint !==
        recipe.fingerprint
      )
        throw new Error(t("execution.invalidRecipe"));
      await checkCommand(root, command, signal);
    }
    signal.throwIfAborted();
    const checked = await snapshot(worktree);
    if ((await gitText(worktree, ["rev-parse", `${checked}^{tree}`])) !== tree)
      throw new Error(t("goal.projectChanged"));
    if (
      approvedRecipe(preferences, change.originRoot)?.fingerprint !==
      recipe.fingerprint
    )
      throw new Error(t("execution.invalidRecipe"));
  } finally {
    await git(repository, [
      ...disabledHooks,
      "worktree",
      "remove",
      "--force",
      worktree,
    ]).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}

async function checkCommand(
  root: string,
  command: string[],
  signal: AbortSignal,
) {
  const check = await run(command, {
    cwd: root,
    signal,
    timeoutMs: commandTimeoutMs,
    maxOutput: maxOutputBytes,
    keep: "tail",
  });
  if (check.code === 0 && !check.timedOut) return;
  const reason = t("goal.failedCheck", { command: command.join(" ") });
  throw new Error(
    [reason, check.stdout.toString(), check.stderr].filter(Boolean).join("\n"),
  );
}
