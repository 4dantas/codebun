import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

export interface FileResolveFolder {
  id: string;
  path: string;
}

export const normalizeRelativePath = (path: string) =>
  path
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");

export function stripLocalFileUrl(pathOrUrl: string): string | null {
  if (!/^file:/i.test(pathOrUrl)) return pathOrUrl;
  const match = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(pathOrUrl);
  if (!match) return null;
  let path = match[1]!;
  if (/^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

export function extractHistoricalWorktreeRelative(
  absolutePath: string,
  worktreesDir: string,
): string | undefined {
  const root = resolve(worktreesDir);
  if (isWithin(absolutePath, root) && absolutePath.length > root.length) {
    const pathInWorktrees = absolutePath.slice(
      root === sep ? 1 : root.length + 1,
    );
    const separatorIndex = pathInWorktrees.indexOf(sep);
    if (separatorIndex > 0 && separatorIndex + 1 < pathInWorktrees.length)
      return pathInWorktrees.slice(separatorIndex + 1);
  }
  const normalized = absolutePath.replaceAll("\\", "/");
  const historicalWorktreePath =
    /\/(?:\.codebun-worktrees|\.claude\/worktrees)\/[^/]+\/(.+)$/.exec(
      normalized,
    );
  return historicalWorktreePath?.[1] || undefined;
}

export function expandCandidatePaths(
  relativePaths: readonly string[],
  folders: readonly FileResolveFolder[],
): string[] {
  const candidates: string[] = [];
  const seenPaths = new Set<string>();
  const addCandidate = (path: string) => {
    const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!normalized || seenPaths.has(normalized)) return;
    seenPaths.add(normalized);
    candidates.push(normalized);
  };
  const folderNames = folders
    .map((folder) => basename(folder.path))
    .filter(Boolean);
  for (const relativePath of relativePaths) {
    const normalized = relativePath.replaceAll("\\", "/");
    addCandidate(normalized);
    const cleaned = normalizeRelativePath(normalized);
    if (cleaned) addCandidate(cleaned);
    if (/^[ab]\//.test(cleaned) && cleaned.length > 2)
      addCandidate(cleaned.slice(2));
    for (const name of folderNames) {
      if (cleaned.startsWith(`${name}/`) && cleaned.length > name.length + 1) {
        addCandidate(cleaned.slice(name.length + 1));
      }
    }
  }
  return candidates;
}

export const expandHomePath = (path: string) => {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
};

export const isWithin = (target: string, root: string) =>
  target === root || target.startsWith(root === sep ? root : root + sep);

export function prioritizeWorkspaceFolders(
  folders: readonly FileResolveFolder[],
  rootId?: string,
  activeRootId?: string,
): FileResolveFolder[] {
  const seenFolderPaths = new Set<string>();
  const ordered: FileResolveFolder[] = [];
  const addFolder = (folder: FileResolveFolder | undefined) => {
    if (!folder) return;
    const absoluteFolderPath = resolve(folder.path);
    if (seenFolderPaths.has(absoluteFolderPath)) return;
    seenFolderPaths.add(absoluteFolderPath);
    ordered.push({ id: folder.id, path: absoluteFolderPath });
  };
  if (rootId) addFolder(folders.find((folder) => folder.id === rootId));
  if (activeRootId)
    addFolder(folders.find((folder) => folder.id === activeRootId));
  for (const folder of folders) addFolder(folder);
  return ordered;
}

export async function isExistingFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}
