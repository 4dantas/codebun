import type { Handlers } from "../api/host";
import type { Change, Requests } from "./shared";
import type { GitSession } from "./session";
import { readOperation } from "./repository-state";
import { discardFile, prepareDiscard } from "./discard-file";
import { hasConflictMarkers } from "./conflict-markers";

export function createChangeHandlers(session: GitSession) {
  const { guards, commands, queries, runMutation } = session;
  const { fail, requireConfirmation, requireBoolean } = guards;
  const { git } = commands;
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

  return {
    diff: ({ path, staged }) => requireDiff(path, staged),
    prepareStage: async ({ path }) => hasConflictMarkers(commands, await requireSelectedChange(path)),
    prepareDiscard: async ({ path }) => {
      const { expected, isUntracked } = await prepareDiscard(session, await requireSelectedChange(path));
      return { expected, isUntracked };
    },
    change: ({ path, action, expected, confirmed, permanent }) =>
      runMutation(action, async () => {
        const change = await requireSelectedChange(path);
        if (action === "stage") {
          if (change.kind === "nestedRepository" ||
              (change.kind === "submodule" && !change.hasSubmoduleCommitChange && !change.conflict))
            return fail("unsupportedRepositoryChange");
          if (await hasConflictMarkers(commands, change)) requireConfirmation(confirmed);
          await git(["add", "-A", "--", ...pathsOf(change)]);
        } else if (action === "unstage") {
          if (change.kind === "nestedRepository") return fail("unsupportedRepositoryChange");
          await unstage(change);
        } else if (action === "discard") {
          requireConfirmation(confirmed);
          return discardFile(session, change, expected, permanent);
        } else return fail("invalidAction");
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
    commit: ({ message, amend, amendedHead, confirmed }) =>
      runMutation("commit", async () => {
        requireBoolean(amend);
        if (amend) requireConfirmation(confirmed);
        if (amend && amendedHead !== (await head())) fail("amendedHeadChanged");
        if (
          typeof message !== "string" ||
          !message.trim() ||
          message.includes("\0")
        )
          fail("commitMessage");
        const operation = await readOperation(commands);
        if (operation && (operation !== "merge" || amend)) fail("continueOperation");
        if ((await changes()).some((change) => change.conflict))
          fail("commitConflict");
        await git(["commit", ...(amend ? ["--amend"] : []), "-m", message]);
      }),
  } satisfies Partial<Handlers<Requests>>;
}
