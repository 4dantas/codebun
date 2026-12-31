import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../process/process";

const workspaceFileLimit = 20_000;

export async function workspaceFiles(cwd: string, limit = workspaceFileLimit) {
  try {
    const listing = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    return parseGitPaths(listing).slice(0, limit);
  } catch {}
  return walkWorkspacePaths(cwd, { limit });
}

export async function workspaceMentionPaths(cwd: string) {
  const ignoredListing = await git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
    .catch(() => undefined);
  const ignoredPaths = ignoredListing ? new Set(parseGitPaths(ignoredListing)) : undefined;
  return walkWorkspacePaths(cwd, { includeFolders: true, ignoredPaths });
}

function parseGitPaths(listing: Buffer) {
  return listing.toString().split("\0").filter(Boolean);
}

function isHiddenPath(name: string, path: string, ignoredPaths?: ReadonlySet<string>) {
  if (name === ".git") return true;
  if (ignoredPaths) return ignoredPaths.has(path);
  return name.startsWith(".") || name === "node_modules";
}

async function readVisibleEntries(cwd: string, directory: string, ignoredPaths?: ReadonlySet<string>) {
  const directoryEntries = await readdir(join(cwd, directory), {
    withFileTypes: true,
  }).catch(() => []);
  return directoryEntries.flatMap((entry) => {
    const isDirectory = entry.isDirectory();
    const path = `${directory}${entry.name}${isDirectory ? "/" : ""}`;
    return isHiddenPath(entry.name, path, ignoredPaths) ? [] : [{ path, isDirectory }];
  });
}

async function walkWorkspacePaths(
  cwd: string,
  { includeFolders, ignoredPaths, limit = Infinity }: {
    includeFolders?: boolean;
    ignoredPaths?: ReadonlySet<string>;
    limit?: number;
  },
) {
  const paths: string[] = [];
  const pendingDirectories = [""];
  while (pendingDirectories.length && paths.length < limit) {
    const directory = pendingDirectories.pop()!;
    for (const { path, isDirectory } of await readVisibleEntries(cwd, directory, ignoredPaths)) {
      if (paths.length >= limit) break;
      if (isDirectory) pendingDirectories.push(path);
      if (includeFolders || !isDirectory) paths.push(path);
    }
  }
  return paths;
}

export function rankFileSearchPath(path: string, typed: string) {
  const bare = path.endsWith("/") ? path.slice(0, -1) : path;
  const name = bare.slice(bare.lastIndexOf("/") + 1);
  if (name.startsWith(typed)) return 0;
  if (name.includes(typed)) return 1;
  if (path.includes(typed)) return 2;
}

export const fileSearchResultLimit = 50;

export function searchFiles(
  files: readonly string[],
  query: string,
  limit = fileSearchResultLimit,
) {
  const typed = query.trim().toLowerCase();
  const ranked: [number, string][] = [];
  for (const file of files) {
    const rank = rankFileSearchPath(file.toLowerCase(), typed);
    if (rank !== undefined) ranked.push([rank, file]);
  }
  return ranked
    .sort((a, b) => a[0] - b[0] || a[1].length - b[1].length)
    .slice(0, limit)
    .map(([, file]) => file);
}
