import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../process/process";

export const commitIdentity = {
  GIT_AUTHOR_NAME: "CodeBun",
  GIT_AUTHOR_EMAIL: "local@codebun",
  GIT_COMMITTER_NAME: "CodeBun",
  GIT_COMMITTER_EMAIL: "local@codebun",
};

export const gitText = async (
  repository: string,
  gitArguments: string[],
  environment: Record<string, string> = {},
) => (await git(repository, gitArguments, environment)).toString().trim();
export async function snapshot(repository: string): Promise<string> {
  const temporaryIndexDirectory = await mkdtemp(join(tmpdir(), "codebun-index-"));
  try {
    const env = {
      GIT_INDEX_FILE: join(temporaryIndexDirectory, "index"),
      ...commitIdentity,
    };
    const [indexPath, parentCommit] = await snapshotIndexAndParent(repository);
    await copyIndexPreservingTimes(indexPath!, env.GIT_INDEX_FILE).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    await git(repository, parentCommit ? ["read-tree", "--reset", parentCommit] : ["read-tree", "--empty"], env);
    await clearSnapshotIndexFlags(repository, env);
    await git(repository, ["add", "-A", "--", "."], env);
    const snapshotTree = await gitText(repository, ["write-tree"], env);
    return await gitText(
      repository,
      [
        "commit-tree",
        snapshotTree,
        ...(parentCommit ? ["-p", parentCommit] : []),
        "-m",
        "CodeBun task snapshot",
      ],
      env,
    );
  } finally {
    await rm(temporaryIndexDirectory, { recursive: true, force: true });
  }
}

async function snapshotIndexAndParent(repository: string): Promise<string[]> {
  const indexAndHead = await gitText(repository, [
    "rev-parse", "--path-format=absolute", "--git-path", "index", "--verify", "--quiet", "HEAD",
  ]).catch(() => undefined);
  return indexAndHead?.split("\n") || [
    await gitText(repository, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
  ];
}

async function copyIndexPreservingTimes(indexPath: string, temporaryIndexPath: string): Promise<void> {
  const indexStat = await stat(indexPath);
  await copyFile(indexPath, temporaryIndexPath);
  await utimes(temporaryIndexPath, indexStat.atime, indexStat.mtime);
}

async function clearSnapshotIndexFlags(repository: string, environment: Record<string, string>): Promise<void> {
  const flaggedPaths = (await git(repository, ["ls-files", "-v", "-z"], environment)).toString().split("\0")
    .filter((entry) => /^[a-zS] /.test(entry)).map((entry) => entry.slice(2));
  const pathBatchSize = 256;
  for (let offset = 0; offset < flaggedPaths.length; offset += pathBatchSize) {
    const paths = flaggedPaths.slice(offset, offset + pathBatchSize);
    await git(repository, ["update-index", "--no-assume-unchanged", "--", ...paths], environment);
    await git(repository, ["update-index", "--no-skip-worktree", "--", ...paths], environment);
  }
}

export function diffBytesWithoutExternalDrivers(repository: string, base: string, result: string) {
  return git(repository, [
    "-c", "core.quotepath=off", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
    "--src-prefix=a/", "--dst-prefix=b/", base, result, "--",
  ]);
}
export async function diffWithoutExternalDrivers(
  repository: string,
  base: string,
  result: string,
): Promise<string> {
  return (await diffBytesWithoutExternalDrivers(repository, base, result)).toString();
}
