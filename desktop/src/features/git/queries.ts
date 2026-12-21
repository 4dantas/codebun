import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { HostContext } from "../api/host";
import type { Branch, Notices, Patch, Worktree } from "./shared";
import { parseWorkingTreeStatus, splitHunks, nonEmptyLines } from "./status-parsing";
import {
  escapesFolder,
  realpathOfNearestExistingFolder,
} from "./repository-paths";
import type { Guards } from "./guards";
import { GitOutputTooLarge, patchFormatArgs, type Commands } from "./commands";

export function createQueries(
  context: HostContext<Notices>,
  guards: Guards,
  commands: Commands,
) {
  const { fail, requireText, requireBoolean } = guards;
  const { root, git, gitIn } = commands;

  const head = async () => {
    const output = await git(["rev-parse", "--verify", "HEAD"], [0, 128]);
    return /^[a-f0-9]{40,64}\n?$/.test(output) ? output.trim() : undefined;
  };

  const changes = async (includeIgnored = false) => {
    const ignoredFlags = includeIgnored ? ["--ignored=matching"] : [];
    const args = [
      "status",
      "--porcelain=v2",
      "--find-renames",
      "-z",
      "--untracked-files=all",
      ...ignoredFlags,
    ];
    return parseWorkingTreeStatus(await git(args));
  };

  const symbolicBranch = async () => {
    const name = await git(
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      [0, 1],
    );
    return name.trim() || undefined;
  };

  const branchName = async () =>
    (await symbolicBranch()) || (await head())?.slice(0, 8) || "HEAD";

  const requirePathInRepository = async (value: unknown) => {
    const path = requireText(value);
    if (isAbsolute(path) || path.split(/[\\/]/).includes(".."))
      fail("invalidPath");
    const top = await root();
    const parent = await realpathOfNearestExistingFolder(
      dirname(resolve(top, path)),
    );
    if (escapesFolder(relative(top, parent))) fail("outsideRepository");
    return path;
  };

  const requireSelectedChange = async (value: unknown) => {
    const path = await requirePathInRepository(value);
    const selected = (await changes()).find((change) => change.path === path);
    if (!selected) fail("refreshList");
    return selected!;
  };

  const untrackedPatch = async (path: string, folder?: string) => {
    const top = folder ?? (await root());
    if ((await lstat(join(top, path))).isDirectory()) return undefined;
    return gitIn(
      top,
      ["diff", ...patchFormatArgs, "--no-index", "--", "/dev/null", path],
      [0, 1],
    );
  };

  const diff = async (path: string, staged: boolean): Promise<Patch> => {
    const change = await requireSelectedChange(path);
    const renameSource = staged && change.oldPath ? [change.oldPath] : [];
    try {
      const patch = change.index === "?" && !staged
        ? (await untrackedPatch(path)) ?? ""
        : await git(["diff", ...patchFormatArgs, ...(staged ? ["--cached"] : []), "--", ...renameSource, path]);
      return { patch, hunks: change.conflict || change.kind ? [] : splitHunks(patch) };
    } catch (error) {
      if (!(error instanceof GitOutputTooLarge)) throw error;
      return { patch: "", hunks: [], isTooLarge: true };
    }
  };

  const requireValidBranch = async (value: unknown) => {
    const name = requireText(value);
    if (name.startsWith("-") || name === "HEAD" || name.startsWith("@{-"))
      fail("invalidBranch");
    await git(["check-ref-format", "--branch", name]);
    return name;
  };

  const branches = async (): Promise<Branch[]> => {
    const [all, merged] = await Promise.all([
      git([
        "for-each-ref",
        "--format=%(refname:short)%00%(HEAD)",
        "refs/heads/",
      ]),
      git(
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
  };

  const remoteBranches = async (): Promise<string[]> => {
    const format = "--format=%(refname:short)%00%(symref)";
    const output = await git(["for-each-ref", format, "refs/remotes/"]);
    return output
      .split("\n")
      .map((line) => line.split("\0"))
      .filter(([name, symbolicTarget]) => name && !symbolicTarget)
      .map(([name]) => name!);
  };

  const parseWorktrees = (porcelain: string, currentPath: string) => {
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
      } else if (!tree) continue;
      else if (field.startsWith("HEAD "))
        tree.head = field.slice("HEAD ".length);
      else if (field.startsWith("branch "))
        tree.branch = field
          .slice("branch ".length)
          .replace(/^refs\/heads\//, "");
      else if (field.startsWith("locked")) tree.locked = true;
    }
    return trees;
  };

  const isActiveTask = (task: { state: string }) =>
    !["completed", "failed", "cancelled"].includes(task.state);

  const attachTask = (tree: Worktree) => {
    const tasks = context.worktreeTasks(tree.path);
    const task = tasks.find(isActiveTask) ?? tasks.at(-1);
    if (!task) return;
    const title = String(task.prompt ?? task.id).split("\n")[0]!;
    tree.task = {
      id: task.id,
      title: title.slice(0, 120),
      isActive: isActiveTask(task),
    };
  };

  const worktrees = async (): Promise<Worktree[]> => {
    const [porcelain, currentPath] = await Promise.all([
      git(["worktree", "list", "--porcelain", "-z"]),
      root(),
    ]);
    const trees = parseWorktrees(porcelain, currentPath);
    trees.forEach(attachTask);
    return trees;
  };

  const renamedFrom = async (target: string) =>
    (await changes()).find((change) => change.path === target)?.oldPath;

  return {
    head,
    changes,
    symbolicBranch,
    branchName,
    requirePathInRepository,
    requireSelectedChange,
    diff,
    requireDiff: (path: string, staged: unknown) =>
      diff(path, requireBoolean(staged)),
    requireValidBranch,
    branches,
    remoteBranches,
    worktrees,
    renamedFrom,
    untrackedPatch,
  };
}

export type Queries = ReturnType<typeof createQueries>;
