import type { Handlers } from "../api/host";
import type { Branch, Requests } from "./shared";
import { patchFormatArgs } from "./commands";
import type { GitSession } from "./session";
import { changeWorktree } from "./worktree-actions";

type BranchInput = Requests["branch"]["input"];

async function announceBranch({ context, commands, queries }: GitSession, output: string) {
  context.emit("branch", { root: commands.cwd(), branch: await queries.branchName() });
  return output;
}

async function switchToRemoteBranch(session: GitSession, action: BranchInput["action"], branch: string) {
  const { commands, guards, queries } = session;
  if (action === "switch" && (await queries.remoteBranches()).includes(branch))
    return announceBranch(session, await commands.git(["switch", "--track", branch]));
  return guards.fail("branchNotFound");
}

function deleteBranch(
  { commands, guards }: GitSession,
  local: Branch,
  { confirmed, force }: BranchInput,
) {
  guards.requireConfirmation(confirmed);
  if (local.current) guards.fail("currentBranch");
  if (!local.merged && force !== true) guards.fail("unmergedBranch");
  return commands.git(["branch", local.merged ? "-d" : "-D", "--", local.name]);
}

async function changeLocalBranch(session: GitSession, local: Branch, input: BranchInput) {
  const { git } = session.commands;
  switch (input.action) {
    case "compare":
      return git(["diff", ...patchFormatArgs, `refs/heads/${local.name}`, "HEAD", "--"]);
    case "switch":
      return announceBranch(session, await git(["switch", local.name]));
    case "delete":
      return deleteBranch(session, local, input);
    default:
      return session.guards.fail("invalidAction");
  }
}

async function changeBranch(session: GitSession, input: BranchInput) {
  const { commands, queries } = session;
  const branch = await queries.requireValidBranch(input.name);
  if (input.action === "create")
    return announceBranch(session, await commands.git(["switch", "-c", branch]));
  const local = (await queries.branches()).find((candidate) => candidate.name === branch);
  if (!local) return switchToRemoteBranch(session, input.action, branch);
  return changeLocalBranch(session, local, input);
}

export function createBranchHandlers(session: GitSession) {
  const { queries, runMutation } = session;
  return {
    branches: queries.branches,
    remoteBranches: queries.remoteBranches,
    branch: (input) => runMutation(input.action, () => changeBranch(session, input)),
    worktrees: queries.worktrees,
    worktree: (input) => runMutation(input.action, () => changeWorktree(session, input)),
  } satisfies Partial<Handlers<Requests>>;
}
