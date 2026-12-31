import { readdir, lstat, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { terminalStates, type Task } from "../../domain/types";
import { git, run } from "../process/process";
import { DAY_MS, listSubdirectories } from "./subdirectories";

export { CACHE_RETENTION_DAYS, cleanStateFiles } from "./state-cleanup";

export const WORKTREE_MAX_AGE_DAYS = 7;
export const WORKTREE_SWEEP_MS = 6 * 3_600_000;

const CACHE_DIRECTORY_TAG = "CACHEDIR.TAG";
const CACHE_DIRECTORY_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

export interface WorktreeUsage {
  count: number;
  bytes: number;
}
export interface WorktreeOwners {
  worktreeTasks(ids: string[]): {
    id: string;
    path: string;
    repository: string;
    state: Task["state"];
    completedAt: string | null;
    updatedAt: string;
    unreviewed: number;
  }[];
}
interface WorktreeEntry {
  path: string;
  task?: ReturnType<WorktreeOwners["worktreeTasks"]>[number];
  lastActivityMs: number;
}

async function readWorktreeEntries(
  directory: string,
  store: WorktreeOwners,
): Promise<WorktreeEntry[]> {
  const names = await listSubdirectories(directory);
  if (!names.length) return [];
  const owners = new Map<string, NonNullable<WorktreeEntry["task"]>>();
  for (const task of store.worktreeTasks(names))
    if (resolve(task.path) === resolve(directory, task.id))
      owners.set(task.id, task);
  const worktrees: WorktreeEntry[] = [];
  for (const name of names) {
    const path = join(directory, name);
    const directoryStat = await lstat(path).catch(() => null);
    if (!directoryStat) continue;
    const task = owners.get(name);
    const taskActivityMs =
      task && Date.parse(task.completedAt || task.updatedAt);
    worktrees.push({
      path,
      task,
      lastActivityMs: taskActivityMs || directoryStat.mtimeMs,
    });
  }
  return worktrees;
}

async function directoryBytes(dir: string) {
  const { stdout } = await run(["du", "-sk", dir]);
  return (Number.parseInt(stdout.toString()) || 0) * 1024;
}

export async function worktreeUsage(directory: string): Promise<WorktreeUsage> {
  const names = await listSubdirectories(directory);
  const sizes = await Promise.all(
    names.map((name) => directoryBytes(join(directory, name))),
  );
  return {
    count: names.length,
    bytes: sizes.reduce((sum, bytes) => sum + bytes, 0),
  };
}

const pendingCleanups = new Map<string, Promise<number>>();
export function cleanWorktrees(
  directory: string,
  store: WorktreeOwners,
  now = Date.now(),
  pruneGit = true,
): Promise<number> {
  const existing = pendingCleanups.get(directory);
  if (existing) return existing;
  const pending = removeFinishedWorktrees(
    directory,
    store,
    now,
    pruneGit,
  ).finally(() => pendingCleanups.delete(directory));
  pendingCleanups.set(directory, pending);
  return pending;
}

async function removeFinishedWorktrees(
  directory: string,
  store: WorktreeOwners,
  now: number,
  pruneGit: boolean,
): Promise<number> {
  if (
    !pruneGit &&
    (await realpath(directory).catch(() => undefined)) !== resolve(directory)
  )
    return 0;
  const candidates = await readWorktreeEntries(directory, store);
  const isExpired = (entry: WorktreeEntry) =>
    now - entry.lastActivityMs > WORKTREE_MAX_AGE_DAYS * DAY_MS;
  const canRemoveTaskWorktree = (entry: WorktreeEntry) =>
    !!entry.task &&
    terminalStates.includes(entry.task.state) &&
    (!entry.task.unreviewed || isExpired(entry));
  const removable = new Set(
    candidates.filter((entry) =>
      entry.task ? canRemoveTaskWorktree(entry) : isExpired(entry),
    ),
  );
  for (const entry of candidates)
    if (entry.task && terminalStates.includes(entry.task.state) && !removable.has(entry))
      await removeBuildCaches(entry.path);
  const repositories = new Set<string>();
  let removed = 0;
  for (const entry of removable) {
    const repository = entry.task?.repository;
    if (repository && pruneGit) {
      repositories.add(repository);
      await git(repository, [
        "worktree",
        "remove",
        "--force",
        entry.path,
      ]).catch(() => {});
    }
    await rm(entry.path, { recursive: true, force: true }).catch(() => {});
    removed++;
  }
  for (const repository of repositories)
    await git(repository, ["worktree", "prune"]).catch(() => {});
  return removed;
}

async function isTaggedCacheDirectory(directory: string) {
  const tag = await readFile(join(directory, CACHE_DIRECTORY_TAG), "utf8").catch(() => "");
  return tag.startsWith(CACHE_DIRECTORY_SIGNATURE);
}

export async function removeBuildCaches(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".git") continue;
    const path = join(directory, entry.name);
    if (await isTaggedCacheDirectory(path)) await rm(path, { recursive: true, force: true }).catch(() => {});
    else await removeBuildCaches(path);
  }
}
