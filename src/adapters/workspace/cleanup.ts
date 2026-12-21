import { readdir, lstat, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { terminalStates, type Task } from "../../domain/types";
import { isProcessAlive } from "../storage/store";
import { git, run } from "../process/process";

export const WORKTREE_MAX_AGE_DAYS = 7;
export const WORKTREE_SWEEP_MS = 6 * 3_600_000;

const DAY_MS = 86_400_000;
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

async function listSubdirectories(directory: string) {
  return (await readdir(directory, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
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

export const CACHE_RETENTION_DAYS = 7;

async function isLocalDirectory(path: string) {
  const pathStat = await lstat(path).catch(() => undefined);
  return (
    pathStat?.isDirectory() &&
    (await realpath(path).catch(() => undefined)) === resolve(path)
  );
}

const withoutEscapes = (text: string) => text.replace(/\\+[nrt]/g, " ").replaceAll("\\", "");

const continuesFileName = /^(?:[\p{L}\p{N}_~-]|\.[\p{L}\p{N}])/u;
const precedesWholePath = /(?:^|:\/\/|[^\p{L}\p{N}_.~/-])$/u;
const URL_SCHEME_SEPARATOR_LENGTH = 3;

function isPathCited(citedText: string, path: string) {
  for (let at = citedText.indexOf(path); at >= 0; at = citedText.indexOf(path, at + 1))
    if (
      precedesWholePath.test(citedText.slice(Math.max(0, at - URL_SCHEME_SEPARATOR_LENGTH), at)) &&
      !continuesFileName.test(citedText.slice(at + path.length, at + path.length + 2))
    ) return true;
  return false;
}

export async function cleanStateFiles(directory: string, now = Date.now(), citations: string[] = []) {
  directory = resolve(directory);
  if (!(await isLocalDirectory(directory))) return;
  const cutoff = now - CACHE_RETENTION_DAYS * DAY_MS;
  const isExpired = async (path: string) => {
    const stat = await lstat(path).catch(() => undefined);
    return !!stat && stat.mtimeMs < cutoff;
  };
  const removeExpiredFiles = async (dir: string, isKept: (name: string) => boolean = () => false) => {
    if (!(await isLocalDirectory(dir))) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if ((entry.isFile() || entry.isSymbolicLink()) && !isKept(entry.name) && (await isExpired(path)))
        await rm(path, { force: true });
    }
  };
  const citedText = withoutEscapes(citations.join("\n").replaceAll("~/", `${homedir()}/`));
  const attachments = join(directory, "clipboard");
  await removeExpiredFiles(attachments, (name) =>
    isPathCited(citedText, withoutEscapes(join(attachments, name))),
  );
  const processes = join(directory, "processes");
  await removeExpiredFiles(processes);
  if (await isLocalDirectory(processes)) {
    for (const name of await listSubdirectories(processes)) {
      if (!/^[a-f0-9]{12}$/.test(name)) continue;
      const path = join(processes, name);
      await removeExpiredFiles(path);
      await rmdir(path).catch(() => {});
    }
  }
  for (const category of ["codegraph", "lightpanda"])
    await removeExpiredToolBundles(join(directory, category), isExpired);
}

async function removeExpiredToolBundles(
  root: string,
  isExpired: (path: string) => Promise<boolean>,
) {
  const versions = join(root, "versions");
  if (!(await isLocalDirectory(versions))) return;
  for (const name of await listSubdirectories(versions)) {
    const bundle = join(versions, name);
    if (!(await isExpired(bundle))) continue;
    if (
      (await readdir(bundle)).some((marker) => {
        const pid = Number(/^\.codebun-session-(\d+)$/.exec(marker)?.[1]);
        return (
          Number.isInteger(pid) &&
          pid > 0 &&
          pid <= 2_147_483_647 &&
          isProcessAlive(pid)
        );
      })
    )
      continue;
    const current = await realpath(join(root, "current")).catch(
      () => undefined,
    );
    if (current === bundle || current?.startsWith(bundle + sep)) continue;
    await rm(bundle, { recursive: true, force: true });
  }
}
