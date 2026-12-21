import type { Handlers } from "../api/host";
import type { Requests, Worktree } from "./shared";
import { fullHashPattern } from "./guards";
import { maxOutputLength, patchFormatArgs } from "./commands";
import type { GitSession } from "./session";

export function createBranchHandlers({
  context,
  guards,
  commands,
  queries,
  runMutation,
}: GitSession) {
  const { fail, requireConfirmation } = guards;
  const { cwd, exec, git, gitIn } = commands;
  const {
    branchName,
    branches,
    remoteBranches,
    worktrees,
    requireValidBranch,
    untrackedPatch,
  } = queries;

  const announceBranch = async (output: string) => {
    context.emit("branch", { root: cwd(), branch: await branchName() });
    return output;
  };

  const appendUntrackedPatches = async (trackedPatch: string, folder: string) => {
    const listed = await gitIn(folder, ["ls-files", "--others", "--exclude-standard", "-z"]);
    let patches = trackedPatch;
    for (const path of listed.split("\0").filter(Boolean)) {
      patches += (await untrackedPatch(path, folder)) ?? "";
      if (patches.length >= maxOutputLength) fail("resultTooLarge");
    }
    return patches;
  };

  const compareWithMainWorktree = async (
    main: Worktree | undefined,
    tree: Worktree,
  ) => {
    if (!main?.head || !fullHashPattern.test(main.head)) fail("noCommit");
    const tracked = await gitIn(tree.path, ["diff", ...patchFormatArgs, main!.head, "--"]);
    return appendUntrackedPatches(tracked, tree.path);
  };

  const removeWorktree = async ({
    main,
    current,
    locked,
    task,
    path,
  }: Worktree) => {
    if (main || current || locked || task?.isActive) fail("worktreeInUse");
    const ignoredFiles = await exec([
      "git",
      "-C",
      path,
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
    ]);
    if (ignoredFiles) fail("ignoredFiles");
    return git(["worktree", "remove", "--", path]);
  };

  return {
    branches,
    remoteBranches,
    branch: ({ action, name, confirmed, force }) =>
      runMutation(action, async () => {
        const branch = await requireValidBranch(name);
        if (action === "create")
          return announceBranch(await git(["switch", "-c", branch]));
        const local = (await branches()).find(
          (candidate) => candidate.name === branch,
        );
        if (
          !local &&
          action === "switch" &&
          (await remoteBranches()).includes(branch)
        )
          return announceBranch(await git(["switch", "--track", branch]));
        if (!local) fail("branchNotFound");
        if (action === "compare")
          return git([
            "diff",
            ...patchFormatArgs,
            `refs/heads/${branch}`,
            "HEAD",
            "--",
          ]);
        if (action === "switch")
          return announceBranch(await git(["switch", branch]));
        if (action === "delete") {
          requireConfirmation(confirmed);
          if (local!.current) fail("currentBranch");
          if (!local!.merged && force !== true) fail("unmergedBranch");
          return git(["branch", local!.merged ? "-d" : "-D", "--", branch]);
        }
        return fail("invalidAction");
      }),
    worktrees,
    worktree: ({ action, path, confirmed }) =>
      runMutation(action, async () => {
        const trees = await worktrees();
        const tree = trees.find((candidate) => candidate.path === path);
        if (!tree) fail("worktreeNotFound");
        if (action === "compare")
          return compareWithMainWorktree(trees[0], tree!);
        if (action !== "remove") return fail("invalidAction");
        requireConfirmation(confirmed);
        return removeWorktree(tree!);
      }),
  } satisfies Partial<Handlers<Requests>>;
}
