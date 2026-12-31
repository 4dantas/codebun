import type { Requests, Worktree } from "./shared";
import { fullHashPattern } from "./guards";
import { maxOutputLength, patchFormatArgs } from "./commands";
import type { GitSession } from "./session";

async function appendUntrackedPatches(
  { guards, commands, queries }: GitSession,
  trackedPatch: string,
  folder: string,
) {
  const listed = await commands.gitIn(folder, ["ls-files", "--others", "--exclude-standard", "-z"]);
  let patches = trackedPatch;
  for (const path of listed.split("\0").filter(Boolean)) {
    patches += (await queries.untrackedPatch(path, folder)) ?? "";
    if (patches.length >= maxOutputLength) guards.fail("resultTooLarge");
  }
  return patches;
}

async function compareWithMainWorktree(
  session: GitSession,
  main: Worktree | undefined,
  tree: Worktree,
) {
  if (!main?.head || !fullHashPattern.test(main.head)) session.guards.fail("noCommit");
  const tracked = await session.commands.gitIn(tree.path, ["diff", ...patchFormatArgs, main!.head, "--"]);
  return appendUntrackedPatches(session, tracked, tree.path);
}

const isWorktreeBusy = ({ main, current, locked, task }: Worktree) =>
  [main, current, locked, task?.isActive].some(Boolean);

async function removeWorktree({ guards, commands }: GitSession, tree: Worktree) {
  if (isWorktreeBusy(tree)) guards.fail("worktreeInUse");
  const ignoredFiles = await commands.exec([
    "git",
    "-C",
    tree.path,
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ]);
  if (ignoredFiles) guards.fail("ignoredFiles");
  return commands.git(["worktree", "remove", "--", tree.path]);
}

export async function changeWorktree(
  session: GitSession,
  { action, path, confirmed }: Requests["worktree"]["input"],
) {
  const { guards, queries } = session;
  const trees = await queries.worktrees();
  const tree = trees.find((candidate) => candidate.path === path);
  if (!tree) return guards.fail("worktreeNotFound");
  if (action === "compare") return compareWithMainWorktree(session, trees[0], tree);
  if (action !== "remove") return guards.fail("invalidAction");
  guards.requireConfirmation(confirmed);
  return removeWorktree(session, tree);
}
