import { basename, isAbsolute, join, resolve } from "node:path";
import { locateFile } from "../../contracts/document-links";
import { normalizeRelativePath, expandHomePath, isExistingFile } from "./file-paths";
import { existingAllowedEntry, type SearchScope, findInFolders } from "./file-lookup";
import { walkWorkspaceForFile } from "./file-walk";
import { type FileResolveOptions } from "./file-resolve";

export function matchInList(
  query: string,
  files: readonly string[],
): string | undefined {
  return locateFile(normalizeRelativePath(query), files);
}

export async function findInScopeDirectory(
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

export async function findAmongGrantedFiles(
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

export async function findInListedFiles(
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

export async function findByWalkingFolders(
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

export async function findByCandidates(
  candidates: string[],
  options: FileResolveOptions,
  scope: SearchScope,
) {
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
