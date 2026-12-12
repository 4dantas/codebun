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
  const { head, requirePathInRepository } = queries;

  const optionalPathspec = async (path?: string) =>
    path ? [await requirePathInRepository(path)] : [];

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
    show: async ({ hash, path }) =>
      git([
        "show",
        ...patchFormatArgs,
        "--format=",
        requireCommitHash(hash),
        "--",
        ...(await optionalPathspec(path)),
      ]),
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
        if (action === "save")
          return git([
            "stash",
            "push",
            "--include-untracked",
            "-m",
            message?.trim() || "CodeBun",
          ]);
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
        return git(["stash", action, stashRef]);
      }),
  } satisfies Partial<Handlers<Requests>>;
}
