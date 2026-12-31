import { normalize } from "node:path";
import type { HostContext } from "../api/host";
import type { Branch, Notices, Worktree } from "./shared";
import type { Guards } from "./guards";
import type { Commands } from "./commands";
import { nonEmptyLines } from "./status-parsing";

export interface QueryScope {
  context: HostContext<Notices>;
  guards: Guards;
  commands: Commands;
}

export async function requireValidBranch({ guards, commands }: QueryScope, value: unknown) {
  const name = guards.requireText(value);
  if (name.startsWith("-") || name === "HEAD" || name.startsWith("@{-"))
    guards.fail("invalidBranch");
  await commands.git(["check-ref-format", "--branch", name]);
  return name;
}

export async function readBranches({ commands }: QueryScope): Promise<Branch[]> {
  const [all, merged] = await Promise.all([
    commands.git([
      "for-each-ref",
      "--format=%(refname:short)%00%(HEAD)",
      "refs/heads/",
    ]),
    commands.git(
      [
        "for-each-ref",
        "--merged=HEAD",
        "--format=%(refname:short)",
        "refs/heads/",
      ],
      [0, 128],
    ),
  ]);
  const mergedNames = new Set(merged.trim().split("\n"));
  return nonEmptyLines(all).map((line) => {
    const [name, headMark] = line.split("\0");
    return {
      name: name!,
      current: headMark === "*",
      merged: mergedNames.has(name!),
    };
  });
}

export async function readRemoteBranches({ commands }: QueryScope): Promise<string[]> {
  const format = "--format=%(refname:short)%00%(symref)";
  const output = await commands.git(["for-each-ref", format, "refs/remotes/"]);
  return output
    .split("\n")
    .map((line) => line.split("\0"))
    .filter(([name, symbolicTarget]) => name && !symbolicTarget)
    .map(([name]) => name!);
}

function describeWorktreeField(tree: Worktree, field: string) {
  if (field.startsWith("HEAD "))
    tree.head = field.slice("HEAD ".length);
  else if (field.startsWith("branch "))
    tree.branch = field
      .slice("branch ".length)
      .replace(/^refs\/heads\//, "");
  else if (field.startsWith("locked")) tree.locked = true;
}

function parseWorktrees(porcelain: string, currentPath: string) {
  const trees: Worktree[] = [];
  let tree: Worktree | undefined;
  for (const field of porcelain.split("\0")) {
    if (field.startsWith("worktree ")) {
      const path = normalize(field.slice("worktree ".length));
      const isMain = trees.length === 0;
      tree = {
        path,
        head: "",
        main: isMain,
        current: path === currentPath,
        locked: false,
      };
      trees.push(tree);
    } else if (tree) describeWorktreeField(tree, field);
  }
  return trees;
}

const isActiveTask = (task: { state: string }) =>
  !["completed", "failed", "cancelled"].includes(task.state);

function attachTask({ context }: QueryScope, tree: Worktree) {
  const tasks = context.worktreeTasks(tree.path);
  const task = tasks.find(isActiveTask) ?? tasks.at(-1);
  if (!task) return;
  const title = String(task.prompt ?? task.id).split("\n")[0]!;
  tree.task = {
    id: task.id,
    title: title.slice(0, 120),
    isActive: isActiveTask(task),
  };
}

export async function readWorktrees(scope: QueryScope): Promise<Worktree[]> {
  const [porcelain, currentPath] = await Promise.all([
    scope.commands.git(["worktree", "list", "--porcelain", "-z"]),
    scope.commands.root(),
  ]);
  const trees = parseWorktrees(porcelain, currentPath);
  trees.forEach((tree) => attachTask(scope, tree));
  return trees;
}
