import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { resolveEngineHome } from "../../../../src/adapters/engines/manifest";
import { stateDirectory } from "../../../../src/adapters/storage/store";
import { locateFile } from "../../contracts/document-links";

export interface FileResolveFolder {
  id: string;
  path: string;
}

export interface FileResolveWorktree {
  worktree: string;
  executionRoot?: string;
  rootId?: string;
}

export interface FileResolveOptions {
  path: string;
  directory?: string;
  rootId?: string;
  folders: readonly FileResolveFolder[];
  activeRootId?: string;
  grants?: ReadonlySet<string>;
  worktrees?: readonly FileResolveWorktree[];
  worktreesDir?: string;
  listFiles?: (root: string, fresh?: boolean) => Promise<readonly string[]>;
}

interface ResolvedEntry {
  path: string;
  directory: boolean;
}

const ignoredDirectoryNames = new Set([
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

const maximumSearchDepth = 10;
const maximumVisitedEntries = 8000;

const normalizeRelativePath = (path: string) =>
  path
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");

function stripLocalFileUrl(pathOrUrl: string): string | null {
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

function extractHistoricalWorktreeRelative(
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

function expandCandidatePaths(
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

const expandHomePath = (path: string) => {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
};

const isWithin = (target: string, root: string) =>
  target === root || target.startsWith(root === sep ? root : root + sep);

export async function resolveGeneratedImage(path: string): Promise<string | undefined> {
  const root = resolve(resolveEngineHome("codex"), "generated_images");
  if (!isAbsolute(path) || !/\.png$/i.test(path)) return;
  const candidate = resolve(path);
  if (!isWithin(candidate, root)) return;
  try {
    const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
    if (isWithin(realCandidate, realRoot) && (await isExistingFile(realCandidate))) return candidate;
  } catch {}
}

function prioritizeWorkspaceFolders(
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

async function isExistingFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function isAllowedTarget(
  target: string,
  folders: readonly FileResolveFolder[],
  grants?: ReadonlySet<string>,
): boolean {
  if (grants?.has(target)) return true;
  return folders.some((folder) => isWithin(target, folder.path));
}

async function existingAllowedEntry(
  candidate: string,
  folders: readonly FileResolveFolder[],
  grants?: ReadonlySet<string>,
): Promise<ResolvedEntry | null> {
  const target = resolve(candidate);
  if (!isAllowedTarget(target, folders, grants)) return null;
  const targetStats = await stat(target).catch(() => undefined);
  if (targetStats?.isFile()) return { path: target, directory: false };
  if (!targetStats?.isDirectory()) return null;
  const realTargetPath = await realpath(target).catch(() => undefined);
  if (!realTargetPath) return null;
  for (const folder of folders) {
    if (!isWithin(target, folder.path)) continue;
    const root = await realpath(folder.path).catch(() => undefined);
    if (root && isWithin(realTargetPath, root))
      return { path: target, directory: true };
  }
  return null;
}

export function matchInList(
  query: string,
  files: readonly string[],
): string | undefined {
  return locateFile(normalizeRelativePath(query), files);
}

interface PendingDirectory {
  absolutePath: string;
  relativePath: string;
  depth: number;
}

async function walkWorkspaceForFile(
  root: string,
  candidates: readonly string[],
): Promise<string | null> {
  const normalizedCandidates = candidates
    .map(normalizeRelativePath)
    .filter(Boolean);
  if (!normalizedCandidates.length) return null;

  const directories: PendingDirectory[] = [
    { absolutePath: root, relativePath: "", depth: 0 },
  ];
  let visitedEntries = 0;
  let caseInsensitiveMatch: string | null = null;

  for (
    let directoryIndex = 0;
    directoryIndex < directories.length &&
    visitedEntries < maximumVisitedEntries;
    directoryIndex++
  ) {
    const directory = directories[directoryIndex]!;
    const entries = await readdir(directory.absolutePath, {
      withFileTypes: true,
    }).catch(() => []);
    for (const entry of entries) {
      if (visitedEntries >= maximumVisitedEntries) break;
      visitedEntries++;
      const absolutePath = join(directory.absolutePath, entry.name);
      const relativePath = directory.relativePath
        ? `${directory.relativePath}/${entry.name}`
        : entry.name;
      if (entry.isDirectory()) {
        enqueueSearchDirectory(
          directories,
          directory,
          entry,
          absolutePath,
          relativePath,
        );
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      for (const candidate of normalizedCandidates) {
        if (
          matchesFilePath(relativePath, candidate) &&
          (await isExistingFile(absolutePath))
        )
          return absolutePath;
        if (
          !caseInsensitiveMatch &&
          matchesFilePath(
            relativePath.toLowerCase(),
            candidate.toLowerCase(),
          ) &&
          (await isExistingFile(absolutePath))
        )
          caseInsensitiveMatch = absolutePath;
      }
    }
  }

  return caseInsensitiveMatch;
}

function enqueueSearchDirectory(
  directories: PendingDirectory[],
  parent: PendingDirectory,
  entry: Dirent,
  absolutePath: string,
  relativePath: string,
) {
  if (
    parent.depth < maximumSearchDepth &&
    !ignoredDirectoryNames.has(entry.name)
  )
    directories.push({ absolutePath, relativePath, depth: parent.depth + 1 });
}

function matchesFilePath(relativePath: string, candidate: string) {
  return relativePath === candidate || relativePath.endsWith(`/${candidate}`);
}

type SearchScope = {
  folders: ReturnType<typeof prioritizeWorkspaceFolders>;
  grants: FileResolveOptions["grants"];
};

async function findInFolders(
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

const pathBelowRoot = (root: string, path: string) =>
  path.slice(root === sep ? 1 : root.length + 1);

async function resolveAbsolutePath(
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

async function resolveFromSymlinkedFolder(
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

async function findInScopeDirectory(
  input: string,
  directory: string,
  scope: SearchScope,
) {
  const scopeDirectory = expandHomePath(directory.trim());
  if (!scopeDirectory) return undefined;
  if (isAbsolute(scopeDirectory))
    return await existingAllowedEntry(
      resolve(scopeDirectory, input),
      scope.folders,
      scope.grants,
    );
  return findInFolders([join(scopeDirectory, input)], scope);
}

async function findAmongGrantedFiles(
  candidates: string[],
  grants: NonNullable<FileResolveOptions["grants"]>,
) {
  for (const candidate of candidates) {
    const normalizedCandidate = normalizeRelativePath(candidate).toLowerCase();
    if (!normalizedCandidate) continue;
    for (const granted of grants) {
      const path = resolve(granted);
      if (
        basename(path).toLowerCase() !== normalizedCandidate &&
        !path.toLowerCase().endsWith(`/${normalizedCandidate}`)
      )
        continue;
      if (await isExistingFile(path)) return { path, directory: false };
    }
  }
  return undefined;
}

async function findInListedFiles(
  candidates: string[],
  listFiles: NonNullable<FileResolveOptions["listFiles"]>,
  { folders, grants }: SearchScope,
) {
  for (const shouldRefresh of [false, true] as const) {
    for (const folder of folders) {
      const files = await listFiles(folder.path, shouldRefresh).catch(() => []);
      for (const candidate of candidates) {
        const matched = matchInList(candidate, files);
        if (!matched) continue;
        const found = await existingAllowedEntry(
          resolve(folder.path, matched),
          folders,
          grants,
        );
        if (found) return found;
      }
    }
  }
  return undefined;
}

async function findByWalkingFolders(
  candidates: string[],
  { folders, grants }: SearchScope,
) {
  for (const folder of folders) {
    const walkedPath = await walkWorkspaceForFile(folder.path, candidates);
    if (!walkedPath) continue;
    const verified = await existingAllowedEntry(walkedPath, folders, grants);
    if (verified) return verified;
  }
  return undefined;
}

export async function resolveWorkspaceFilePath(
  options: FileResolveOptions,
): Promise<ResolvedEntry | null> {
  const decodedPath = stripLocalFileUrl(options.path.trim());
  if (!decodedPath) return null;

  const folders = prioritizeWorkspaceFolders(
    options.folders,
    options.rootId,
    options.activeRootId,
  );
  const requestedPath = expandHomePath(decodedPath);
  const scope: SearchScope = { folders, grants: options.grants };
  let relativeInputs = [requestedPath];

  if (isAbsolute(requestedPath)) {
    const { found, relativeCandidates } = await resolveAbsolutePath(
      resolve(requestedPath),
      options,
      scope,
    );
    if (found) return found;
    const generatedImage = await resolveGeneratedImage(requestedPath);
    if (generatedImage) return { path: generatedImage, directory: false };
    if (!relativeCandidates.length) return null;
    relativeInputs = relativeCandidates;
  }

  const candidates = expandCandidatePaths(relativeInputs, folders);

  if (!isAbsolute(requestedPath) && options.directory) {
    const found = await findInScopeDirectory(
      requestedPath,
      options.directory,
      scope,
    );
    if (found) return found;
  }

  return (
    (await findInFolders(candidates, scope)) ??
    (options.grants?.size
      ? await findAmongGrantedFiles(candidates, options.grants)
      : undefined) ??
    (options.listFiles
      ? await findInListedFiles(candidates, options.listFiles, scope)
      : undefined) ??
    (await findByWalkingFolders(candidates, scope)) ??
    null
  );
}
