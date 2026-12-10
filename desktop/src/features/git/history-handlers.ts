import type { Handlers } from "../api/host";
import type { Requests } from "./shared";
import { nonEmptyLines } from "./status-parsing";
import { patchFormatArgs } from "./commands";
import type { GitSession } from "./session";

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
      const followArgs = path
        ? ["--follow", "--", await requirePathInRepository(path)]
        : ["--"];
      const output = await git([
        "log",
        "-n",
        "100",
        "--format=%H%x00%an%x00%aI%x00%s",
        ...followArgs,
      ]);
      return nonEmptyLines(output).map((line) => {
        const [hash, author, date, subject] = line.split("\0");
        return { hash: hash!, author: author!, date: date!, subject: subject! };
      });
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
