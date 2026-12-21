import type { Handlers } from "../api/host";
import type { Commit, Requests } from "./shared";
import { nonEmptyLines } from "./status-parsing";
import { patchFormatArgs } from "./commands";
import type { GitSession } from "./session";

const commitFormat = "%H%x00%an%x00%aI%x00%s";

function readHistoryCommit([hash, author, date, subject]: string[]): Commit {
  return { hash: hash!, author: author!, date: date!, subject: subject! };
}

function readFollowedHistory(output: string): Commit[] {
  const fields = output.split("\0");
  const commits: Commit[] = [];
  let index = 1;
  while (fields[index]) {
    const commit = readHistoryCommit(fields.slice(index, index + 4));
    index += 4;
    const path = fields[index]?.replace(/^\n/, "");
    if (path) commit.path = path;
    while (fields[index]) index++;
    index++;
    commits.push(commit);
  }
  return commits;
}

export function createHistoryHandlers({
  guards,
  commands,
  queries,
  runMutation,
}: GitSession) {
  const { fail, requireConfirmation, requireCommitHash, requireStashRef } =
    guards;
  const { git } = commands;
  const { head, changes, requirePathInRepository } = queries;

  const pathsInCommit = async (hash: string, path?: string) => {
    if (!path) return [];
    const repositoryPath = await requirePathInRepository(path);
    const statuses = await git([
      "show", "--format=", "--name-status", "-z", "--find-renames",
      "--diff-merges=first-parent", hash,
    ]);
    const fields = statuses.split("\0");
    const renamedAt = fields.findIndex(
      (field, index) => /^R\d+$/.test(field) && fields[index + 2] === repositoryPath,
    );
    return renamedAt < 0 ? [repositoryPath] : [fields[renamedAt + 1]!, repositoryPath];
  };

  return {
    history: async ({ path }) => {
      if (!(await head())) return [];
      if (path) {
        const repositoryPath = await requirePathInRepository(path);
        const output = await git([
          "log", "-n", "100", `--format=%x00${commitFormat}`,
          "--name-only", "-z", "--follow", "--", repositoryPath,
        ]);
        return readFollowedHistory(output);
      }
      const output = await git(["log", "-n", "100", `--format=${commitFormat}`, "--"]);
      return nonEmptyLines(output).map((line) => readHistoryCommit(line.split("\0")));
    },
    show: async ({ hash, path }) => {
      const commit = requireCommitHash(hash);
      return git([
        "show",
        ...patchFormatArgs,
        "--diff-merges=first-parent",
        "--format=",
        commit,
        "--",
        ...(await pathsInCommit(commit, path)),
      ]);
    },
    headMessage: async () =>
      (await head()) ? (await git(["log", "-1", "--format=%B", "HEAD", "--"])).trim() : "",
    blame: async ({ path }) =>
      git(["blame", "--date=short", "--", await requirePathInRepository(path)]),
    stashes: async () =>
      nonEmptyLines(await git(["stash", "list", "--format=%gd%x00%gs"])).map(
        (line) => {
          const [stashReference, subject] = line.split("\0");
          return { stashReference: stashReference!, subject: subject! };
        },
      ),
    stash: ({ action, stashReference, message, confirmed }) =>
      runMutation("stash", async () => {
        if (action === "save") {
          if (!(await changes()).length) fail("noChanges");
          return git([
            "stash",
            "push",
            "--include-untracked",
            "-m",
            message?.trim() || "CodeBun",
          ]);
        }
        const stashRef = requireStashRef(stashReference);
        if (action === "show")
          return git([
            "stash",
            "show",
            ...patchFormatArgs,
            "--patch",
            "--include-untracked",
            stashRef,
          ]);
        if (action === "drop" || action === "pop")
          requireConfirmation(confirmed);
        if (!["apply", "pop", "drop"].includes(action))
          return fail("invalidAction");
        if (action === "drop") return git(["stash", action, stashRef]);
        const hadConflicts = (await changes()).some((change) => change.conflict);
        try {
          return await git(["stash", action, stashRef]);
        } catch (error) {
          if (!hadConflicts && (await changes()).some((change) => change.conflict))
            return { warning: guards.messages().stashAppliedWithConflicts };
          throw error;
        }
      }),
  } satisfies Partial<Handlers<Requests>>;
}
