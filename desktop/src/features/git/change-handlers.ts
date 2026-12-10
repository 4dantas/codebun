import { unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Handlers } from "../api/host";
import type { Change, Requests } from "./shared";
import type { GitSession } from "./session";

export function createChangeHandlers({
  guards,
  commands,
  queries,
  runMutation,
}: GitSession) {
  const { fail, requireConfirmation, requireBoolean } = guards;
  const { root, git } = commands;
  const { head, changes, requireSelectedChange, diff, requireDiff } = queries;

  const pathsOf = (change: Change) => [
    change.path,
    ...(change.oldPath ? [change.oldPath] : []),
  ];

  const unstage = async (change: Change) => {
    if (await head())
      await git(["restore", "--staged", "--", ...pathsOf(change)]);
    else await git(["rm", "--cached", "--", change.path]);
  };

  const discard = async (
    change: Change,
    path: string,
    expectedPatch?: string,
  ) => {
    if (change.conflict) fail("discardConflict");
    if ((await diff(path, false)).patch !== expectedPatch) fail("refreshDiff");
    if (change.index === "?") await unlink(join(await root(), change.path));
    else await git(["restore", "--worktree", "--", change.path]);
  };

  return {
    diff: async ({ path, staged }) => requireDiff(path, staged),
    change: ({ path, action, expected, confirmed }) =>
      runMutation(action, async () => {
        const change = await requireSelectedChange(path);
        if (action === "stage")
          await git(["add", "-A", "--", ...pathsOf(change)]);
        else if (action === "unstage") await unstage(change);
        else if (action === "discard") {
          requireConfirmation(confirmed);
          await discard(change, path, expected);
        } else fail("invalidAction");
      }),
    hunk: ({ path, staged, index, expected }) =>
      runMutation(staged ? "unstage" : "stage", async () => {
        requireBoolean(staged);
        const fresh = await diff(path, staged === true);
        if (fresh.patch !== expected) fail("refreshDiff");
        if (!Number.isInteger(index) || index < 0 || !fresh.hunks[index])
          fail("invalidHunk");
        const reverseFlags = staged ? ["--reverse"] : [];
        const args = [
          "apply",
          "--cached",
          ...reverseFlags,
          "--whitespace=nowarn",
        ];
        const options = { input: fresh.hunks[index]! };
        await git([...args, "--check", "-"], undefined, options);
        await git([...args, "-"], undefined, options);
      }),
    commit: ({ message, amend, confirmed }) =>
      runMutation("commit", async () => {
        requireBoolean(amend);
        if (amend) requireConfirmation(confirmed);
        if (
          typeof message !== "string" ||
          !message.trim() ||
          message.includes("\0")
        )
          fail("commitMessage");
        if ((await changes()).some((change) => change.conflict))
          fail("commitConflict");
        await git(["commit", ...(amend ? ["--amend"] : []), "-m", message]);
      }),
  } satisfies Partial<Handlers<Requests>>;
}
