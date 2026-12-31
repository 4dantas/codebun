import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { HostContext } from "../api/host";
import type { Notices, Patch } from "./shared";
import { parseWorkingTreeStatus, splitHunks } from "./status-parsing";
import {
  escapesFolder,
  realpathOfNearestExistingFolder,
} from "./repository-paths";
import type { Guards } from "./guards";
import { GitOutputTooLarge, patchFormatArgs, type Commands } from "./commands";
import {
  type QueryScope,
  readBranches,
  readRemoteBranches,
  readWorktrees,
  requireValidBranch,
} from "./ref-queries";

async function readHead({ commands }: QueryScope) {
  const output = await commands.git(["rev-parse", "--verify", "HEAD"], [0, 128]);
  return /^[a-f0-9]{40,64}\n?$/.test(output) ? output.trim() : undefined;
}

async function readChanges({ commands }: QueryScope, includeIgnored = false) {
  const ignoredFlags = includeIgnored ? ["--ignored=matching"] : [];
  const args = [
    "status",
    "--porcelain=v2",
    "--find-renames",
    "-z",
    "--untracked-files=all",
    ...ignoredFlags,
  ];
  return parseWorkingTreeStatus(await commands.git(args));
}

async function readSymbolicBranch({ commands }: QueryScope) {
  const name = await commands.git(["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1]);
  return name.trim() || undefined;
}

const readBranchName = async (scope: QueryScope) =>
  (await readSymbolicBranch(scope)) || (await readHead(scope))?.slice(0, 8) || "HEAD";

async function requirePathInRepository({ guards, commands }: QueryScope, value: unknown) {
  const path = guards.requireText(value);
  if (isAbsolute(path) || path.split(/[\\/]/).includes(".."))
    guards.fail("invalidPath");
  const top = await commands.root();
  const parent = await realpathOfNearestExistingFolder(
    dirname(resolve(top, path)),
  );
  if (escapesFolder(relative(top, parent))) guards.fail("outsideRepository");
  return path;
}

async function requireSelectedChange(scope: QueryScope, value: unknown) {
  const path = await requirePathInRepository(scope, value);
  const selected = (await readChanges(scope)).find((change) => change.path === path);
  if (!selected) scope.guards.fail("refreshList");
  return selected!;
}

async function readUntrackedPatch({ commands }: QueryScope, path: string, folder?: string) {
  const top = folder ?? (await commands.root());
  if ((await lstat(join(top, path))).isDirectory()) return undefined;
  return commands.gitIn(
    top,
    ["diff", ...patchFormatArgs, "--no-index", "--", "/dev/null", path],
    [0, 1],
  );
}

async function readDiff(scope: QueryScope, path: string, staged: boolean): Promise<Patch> {
  const change = await requireSelectedChange(scope, path);
  const renameSource = staged && change.oldPath ? [change.oldPath] : [];
  const cachedFlags = staged ? ["--cached"] : [];
  try {
    const patch = change.index === "?" && !staged
      ? (await readUntrackedPatch(scope, path)) ?? ""
      : await scope.commands.git(["diff", ...patchFormatArgs, ...cachedFlags, "--", ...renameSource, path]);
    return { patch, hunks: change.conflict || change.kind ? [] : splitHunks(patch) };
  } catch (error) {
    if (!(error instanceof GitOutputTooLarge)) throw error;
    return { patch: "", hunks: [], isTooLarge: true };
  }
}

export function createQueries(
  context: HostContext<Notices>,
  guards: Guards,
  commands: Commands,
) {
  const scope: QueryScope = { context, guards, commands };
  return {
    head: () => readHead(scope),
    changes: (includeIgnored?: boolean) => readChanges(scope, includeIgnored),
    symbolicBranch: () => readSymbolicBranch(scope),
    branchName: () => readBranchName(scope),
    requirePathInRepository: (value: unknown) => requirePathInRepository(scope, value),
    requireSelectedChange: (value: unknown) => requireSelectedChange(scope, value),
    diff: (path: string, staged: boolean) => readDiff(scope, path, staged),
    requireDiff: (path: string, staged: unknown) =>
      readDiff(scope, path, guards.requireBoolean(staged)),
    requireValidBranch: (value: unknown) => requireValidBranch(scope, value),
    branches: () => readBranches(scope),
    remoteBranches: () => readRemoteBranches(scope),
    worktrees: () => readWorktrees(scope),
    renamedFrom: async (target: string) =>
      (await readChanges(scope)).find((change) => change.path === target)?.oldPath,
    untrackedPatch: (path: string, folder?: string) => readUntrackedPatch(scope, path, folder),
  };
}

export type Queries = ReturnType<typeof createQueries>;
