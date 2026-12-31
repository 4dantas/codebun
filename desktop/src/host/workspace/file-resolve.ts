import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { resolveEngineHome } from "../../../../src/adapters/engines/manifest";
import {
  type FileResolveFolder,
  stripLocalFileUrl,
  expandCandidatePaths,
  expandHomePath,
  isWithin,
  prioritizeWorkspaceFolders,
  isExistingFile,
} from "./file-paths";
import { type ResolvedEntry, type SearchScope } from "./file-lookup";
import { resolveAbsolutePath } from "./file-resolve-absolute";
import { findInScopeDirectory, findByCandidates } from "./file-find";
export { matchInList } from "./file-find";
export { type FileResolveFolder } from "./file-paths";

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

  if (!isAbsolute(requestedPath))
    return searchRelativePaths(options, scope, { requestedPath, relativeInputs: [requestedPath] });

  return resolveAbsoluteRequest(options, scope, requestedPath);
}

async function resolveAbsoluteRequest(
  options: FileResolveOptions,
  scope: SearchScope,
  requestedPath: string,
) {
  const { found, relativeCandidates } = await resolveAbsolutePath(
    resolve(requestedPath),
    options,
    scope,
  );
  if (found) return found;
  const generatedImage = await resolveGeneratedImage(requestedPath);
  if (generatedImage) return { path: generatedImage, directory: false };
  if (!relativeCandidates.length) return null;
  return searchRelativePaths(options, scope, { requestedPath, relativeInputs: relativeCandidates });
}

async function searchRelativePaths(
  options: FileResolveOptions,
  scope: SearchScope,
  { requestedPath, relativeInputs }: { requestedPath: string; relativeInputs: string[] },
) {
  const candidates = expandCandidatePaths(relativeInputs, scope.folders);

  if (!isAbsolute(requestedPath) && options.directory) {
    const found = await findInScopeDirectory(
      requestedPath,
      options.directory,
      scope,
    );
    if (found) return found;
  }

  return findByCandidates(candidates, options, scope);
}
