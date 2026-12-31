import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkKind } from "../../domain/models/outcomes";
import type { ChangeSet } from "../../domain/types";
import { t } from "../../i18n/core";
import { git, run } from "../process/process";
import { ACTIONS_FILE, readActions, type ProjectActions } from "./actions";

export const maxCheckOutput = 1600;

export async function setupNewWorktree(worktree: string, executionRoot: string, repository: string) {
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

interface WorktreePlace {
  worktree: string;
  repository: string;
  evidenceDirectory?: string;
}

async function runWorktreeCommand(
  command: string[],
  cwd: string,
  { worktree, repository, evidenceDirectory }: WorktreePlace,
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
    const { code, failed, output } = await runWorktreeCommand(command, cwd, { worktree, repository });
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
const maxEvidenceFiles = 24;

async function listEvidence(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && /\.(png|jpe?g|webp|gif|mp4|webm|txt|log|json|xml|pdf)$/i.test(entry.name))
    .slice(0, maxEvidenceFiles).map(entry => join(directory, entry.name));
}

export async function runFinish(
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
      const { code, failed, output } = await runWorktreeCommand(command, change.executionRoot, {
        worktree: change.worktree,
        repository: change.repository,
        evidenceDirectory: directory,
      });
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
