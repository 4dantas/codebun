import { realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { stateDirectory } from "../../../../src/adapters/storage/store";
import {
  extractHistoricalWorktreeRelative,
  isWithin,
  prioritizeWorkspaceFolders,
} from "./file-paths";
import { existingAllowedEntry, type SearchScope, findInFolders } from "./file-lookup";
import { type FileResolveOptions } from "./file-resolve";

export const pathBelowRoot = (root: string, path: string) =>
  path.slice(root === sep ? 1 : root.length + 1);

export async function resolveAbsolutePath(
  absolutePath: string,
  options: FileResolveOptions,
  scope: SearchScope,
) {
  const { folders, grants } = scope;
  const relativeCandidates: string[] = [];

  for (const taskWorktree of options.worktrees ?? []) {
    const worktree = resolve(
      taskWorktree.executionRoot ?? taskWorktree.worktree,
    );
    if (!isWithin(absolutePath, worktree)) continue;
    const relativePath = pathBelowRoot(worktree, absolutePath);
    if (relativePath) relativeCandidates.push(relativePath);
    const preferred = prioritizeWorkspaceFolders(
      folders,
      taskWorktree.rootId ?? options.rootId,
      options.activeRootId,
    );
    const found = await findInFolders(
      [relativePath],
      { folders: preferred, grants },
      folders,
    );
    if (found) return { found, relativeCandidates };
  }

  const historicalPath = extractHistoricalWorktreeRelative(
    absolutePath,
    options.worktreesDir ?? join(stateDirectory(), "worktrees"),
  );
  if (historicalPath) {
    relativeCandidates.push(historicalPath);
    const found = await findInFolders([historicalPath], scope);
    if (found) return { found, relativeCandidates };
  }

  const direct = await existingAllowedEntry(absolutePath, folders, grants);
  if (direct) return { found: direct, relativeCandidates };

  const fromSymlinkedFolder = await resolveFromSymlinkedFolder(
    absolutePath,
    scope,
    relativeCandidates,
  );
  if (fromSymlinkedFolder)
    return { found: fromSymlinkedFolder, relativeCandidates };

  const containingFolder = folders.find((folder) =>
    isWithin(absolutePath, folder.path),
  );
  if (containingFolder && absolutePath.length > containingFolder.path.length) {
    const relativePath = pathBelowRoot(containingFolder.path, absolutePath);
    if (relativePath) relativeCandidates.push(relativePath);
  }

  return { found: undefined, relativeCandidates };
}

export async function resolveFromSymlinkedFolder(
  absolutePath: string,
  { folders, grants }: SearchScope,
  relativeCandidates: string[],
) {
  for (const folder of folders) {
    const realFolderPath = await realpath(folder.path).catch(() => undefined);
    if (
      !realFolderPath ||
      realFolderPath === folder.path ||
      !isWithin(absolutePath, realFolderPath) ||
      absolutePath.length <= realFolderPath.length
    )
      continue;
    const relativePath = pathBelowRoot(realFolderPath, absolutePath);
    const found = await existingAllowedEntry(
      resolve(folder.path, relativePath),
      folders,
      grants,
    );
    if (found) return found;
    if (relativePath) relativeCandidates.push(relativePath);
  }

  return undefined;
}
