import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { type FileResolveFolder, isWithin, prioritizeWorkspaceFolders } from "./file-paths";
import { type FileResolveOptions } from "./file-resolve";

export interface ResolvedEntry {
  path: string;
  directory: boolean;
}

export function isAllowedTarget(
  target: string,
  folders: readonly FileResolveFolder[],
  grants?: ReadonlySet<string>,
): boolean {
  if (grants?.has(target)) return true;
  return folders.some((folder) => isWithin(target, folder.path));
}

export async function existingAllowedEntry(
  candidate: string,
  folders: readonly FileResolveFolder[],
  grants?: ReadonlySet<string>,
): Promise<ResolvedEntry | null> {
  const target = resolve(candidate);
  if (!isAllowedTarget(target, folders, grants)) return null;
  const targetStats = await stat(target).catch(() => undefined);
  if (targetStats?.isFile()) return { path: target, directory: false };
  const isAllowedDirectory = targetStats?.isDirectory() && (await isDirectoryInsideFolders(target, folders));
  return isAllowedDirectory ? { path: target, directory: true } : null;
}

export async function isDirectoryInsideFolders(target: string, folders: readonly FileResolveFolder[]) {
  const realTargetPath = await realpath(target).catch(() => undefined);
  if (!realTargetPath) return false;
  for (const folder of folders) {
    if (!isWithin(target, folder.path)) continue;
    const root = await realpath(folder.path).catch(() => undefined);
    if (root && isWithin(realTargetPath, root)) return true;
  }
  return false;
}

export type SearchScope = {
  folders: ReturnType<typeof prioritizeWorkspaceFolders>;
  grants: FileResolveOptions["grants"];
};

export async function findInFolders(
  relativePaths: string[],
  { folders, grants }: SearchScope,
  allFolders = folders,
) {
  for (const relativePath of relativePaths) {
    for (const folder of folders) {
      const found = await existingAllowedEntry(
        resolve(folder.path, relativePath),
        allFolders,
        grants,
      );
      if (found) return found;
    }
  }
  return undefined;
}
