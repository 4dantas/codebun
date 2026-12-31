import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { normalizeRelativePath, isExistingFile } from "./file-paths";

export const ignoredDirectoryNames = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "target",
  "coverage",
]);

export const maximumSearchDepth = 10;

export const maximumVisitedEntries = 8000;

export interface PendingDirectory {
  absolutePath: string;
  relativePath: string;
  depth: number;
}

export interface FileWalk {
  candidates: string[];
  directories: PendingDirectory[];
  visitedEntries: number;
  caseInsensitiveMatch: string | null;
}

export async function walkWorkspaceForFile(
  root: string,
  candidates: readonly string[],
): Promise<string | null> {
  const normalizedCandidates = candidates
    .map(normalizeRelativePath)
    .filter(Boolean);
  if (!normalizedCandidates.length) return null;

  const walk: FileWalk = {
    candidates: normalizedCandidates,
    directories: [{ absolutePath: root, relativePath: "", depth: 0 }],
    visitedEntries: 0,
    caseInsensitiveMatch: null,
  };

  for (
    let directoryIndex = 0;
    directoryIndex < walk.directories.length &&
    walk.visitedEntries < maximumVisitedEntries;
    directoryIndex++
  ) {
    const found = await searchDirectory(walk, walk.directories[directoryIndex]!);
    if (found) return found;
  }

  return walk.caseInsensitiveMatch;
}

export async function searchDirectory(walk: FileWalk, directory: PendingDirectory) {
  const entries = await readdir(directory.absolutePath, {
    withFileTypes: true,
  }).catch(() => []);
  for (const entry of entries) {
    if (walk.visitedEntries >= maximumVisitedEntries) return;
    walk.visitedEntries++;
    const found = await visitEntry(walk, directory, entry);
    if (found) return found;
  }
}

export async function visitEntry(walk: FileWalk, directory: PendingDirectory, entry: Dirent) {
  const absolutePath = join(directory.absolutePath, entry.name);
  const relativePath = directory.relativePath
    ? `${directory.relativePath}/${entry.name}`
    : entry.name;
  if (entry.isDirectory())
    return enqueueSearchDirectory(walk.directories, directory, { name: entry.name, absolutePath, relativePath });
  if (entry.isFile() || entry.isSymbolicLink())
    return matchCandidates(walk, { absolutePath, relativePath });
}

export async function matchCandidates(
  walk: FileWalk,
  { absolutePath, relativePath }: { absolutePath: string; relativePath: string },
) {
  for (const candidate of walk.candidates) {
    if (
      matchesFilePath(relativePath, candidate) &&
      (await isExistingFile(absolutePath))
    )
      return absolutePath;
    if (
      !walk.caseInsensitiveMatch &&
      matchesFilePath(
        relativePath.toLowerCase(),
        candidate.toLowerCase(),
      ) &&
      (await isExistingFile(absolutePath))
    )
      walk.caseInsensitiveMatch = absolutePath;
  }
}

export function enqueueSearchDirectory(
  directories: PendingDirectory[],
  parent: PendingDirectory,
  { name, absolutePath, relativePath }: { name: string; absolutePath: string; relativePath: string },
) {
  if (
    parent.depth < maximumSearchDepth &&
    !ignoredDirectoryNames.has(name)
  )
    directories.push({ absolutePath, relativePath, depth: parent.depth + 1 });
  return undefined;
}

export function matchesFilePath(relativePath: string, candidate: string) {
  return relativePath === candidate || relativePath.endsWith(`/${candidate}`);
}
