import { t } from "../../../../src/i18n/core";
import { git, run } from "../../../../src/adapters/process/process";

export const gitFatalExitCode = 128;

export async function findRepositoryRoot(root: string, signal: AbortSignal) {
  const discovery = await run(["git", "rev-parse", "--show-toplevel"], {
    cwd: root,
    env: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    signal,
  });
  if (
    discovery.code === gitFatalExitCode &&
    discovery.stderr.startsWith("fatal: not a git repository (or any ")
  )
    return undefined;
  if (discovery.code !== 0 || discovery.timedOut || discovery.truncated)
    throw new Error(
      discovery.stderr.trim() || "Could not locate the Git repository",
    );
  return discovery.stdout.toString().replace(/\r?\n$/, "");
}

export function requireRepositoryRoot(root: string, repository: string | undefined) {
  if (root !== repository) throw new Error(t("execution.needsProjectRoot"));
}

export async function listGitFiles(cwd: string, options: string[]) {
  const listing = await git(cwd, ["ls-files", "-z", ...options, "--", "."]);
  return listing.toString().split("\0").filter(Boolean);
}

export async function listTrackedFiles(cwd: string) {
  const records = await listGitFiles(cwd, ["--stage"]);
  return records
    .filter((record) => record.startsWith("100"))
    .map((record) => record.slice(record.indexOf("\t") + 1));
}

export function listNewFiles(cwd: string) {
  return listGitFiles(cwd, ["--others", "--exclude-standard"]);
}
