import { t } from "../../i18n/core";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { realpath, stat, readFile } from "node:fs/promises";
import {
  resolve,
  dirname,
  basename,
  relative,
  isAbsolute,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { Workspace, RootFolder, SavedWorkspaceFolder } from "../../domain/types";
import { git } from "../process/process";
export const identity = (path: string) =>
  createHash("sha256").update(path).digest("hex").slice(0, 20);
export async function canonical(path: string) {
  return realpath(path).catch(() => resolve(path));
}
export function within(path: string, root: string) {
  const relativePath = relative(root, path);
  return (
    !relativePath || (!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath))
  );
}
export async function repositoryOf(folder: string) {
  const text = await git(folder, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  return text === undefined ? undefined : canonical(text.toString().trim());
}
async function manifestFolders(file: string) {
  const fileStat = await stat(file);
  if (!fileStat.isFile() || !file.endsWith(".code-workspace"))
    throw new Error(t("workspace.selectFolder"));
  const errors: ParseError[] = [];
  const manifest = parse(await readFile(file, "utf8"), errors, {
    allowTrailingComma: true,
  });
  if (errors.length)
    throw new Error(
      t("workspace.invalidJsonc", {
        error: printParseErrorCode(errors[0]!.error),
      }),
    );
  if (!manifest || !Array.isArray(manifest.folders) || !manifest.folders.length)
    throw new Error(t("workspace.needsFolder"));
  const folders: SavedWorkspaceFolder[] = [];
  for (const folder of manifest.folders) {
    if (typeof folder.path === "string")
      folders.push({ path: resolve(dirname(file), folder.path), name: folder.name });
    else if (typeof folder.uri === "string" && folder.uri.startsWith("file:"))
      folders.push({ path: fileURLToPath(folder.uri), name: folder.name });
    else throw new Error(t("workspace.remoteFolder"));
  }
  return folders;
}
export async function readWorkspaceFolder(path: string, name?: string): Promise<RootFolder> {
  const absolutePath = await canonical(path);
  const available = await stat(absolutePath)
    .then((folderStat) => folderStat.isDirectory())
    .catch(() => false);
  return {
    id: identity(absolutePath),
    name: name || basename(absolutePath),
    path: absolutePath,
    available,
    repository: available ? await repositoryOf(absolutePath) : undefined,
  };
}

export interface SavedWorkspaceFolders {
  savedWorkspaceFolders(workspaceId: string): SavedWorkspaceFolder[];
  hasImportedWorkspaceFile(workspaceId: string): boolean;
  importWorkspaceFile(workspaceId: string, declaredFolders: SavedWorkspaceFolder[]): void;
}

export interface WorkspaceLoadOptions {
  allowUnavailable?: boolean;
  allowMissingSource?: boolean;
  focus?: string;
  savedFolders?: SavedWorkspaceFolders;
  workspaceIdAt?: (source: string) => string;
}

async function declaredFoldersOf(source: string, workspaceId: string, options: WorkspaceLoadOptions) {
  const saved = options.savedFolders;
  const hasImportedFile = !!saved?.hasImportedWorkspaceFile(workspaceId);
  const sourceStat = await stat(source).catch((error) => {
    if (hasImportedFile || options.allowMissingSource) return undefined;
    throw error;
  });
  if (hasImportedFile && !sourceStat?.isDirectory()) return { isFolder: false, declaredFolders: [] };
  if (!sourceStat || sourceStat.isDirectory()) return { isFolder: true, declaredFolders: [{ path: source }] };
  const declaredFolders = await manifestFolders(source);
  saved?.importWorkspaceFile(workspaceId, declaredFolders);
  return { isFolder: false, declaredFolders };
}

export async function loadWorkspace(
  input: string,
  options: WorkspaceLoadOptions = {},
): Promise<Workspace> {
  const source = await canonical(input);
  const workspaceId = options.workspaceIdAt?.(source) ?? identity(source);
  const { isFolder, declaredFolders } = await declaredFoldersOf(source, workspaceId, options);
  const folders: RootFolder[] = [];
  const seen = new Set<string>();
  for (const entry of [...declaredFolders, ...(options.savedFolders?.savedWorkspaceFolders(workspaceId) ?? [])]) {
    const folder = await readWorkspaceFolder(entry.path, entry.name);
    if (seen.has(folder.id)) continue;
    seen.add(folder.id);
    folders.push(folder);
  }
  if (!folders.length) throw new Error(t("workspace.needsFolder"));
  const deepestRootContaining = (path: string) =>
    folders
      .filter((folder) => folder.available && within(path, folder.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
  const active =
    (options.focus && deepestRootContaining(await canonical(options.focus))) ||
    deepestRootContaining(await canonical(process.cwd())) ||
    folders.find((folder) => folder.available);
  if (!active && !options.allowUnavailable)
    throw new Error(t("workspace.noneAvailable"));
  return {
    id: workspaceId,
    name: basename(source).replace(/\.code-workspace$/, ""),
    source: isFolder ? undefined : source,
    folders,
    activeRootId: (active || folders[0]!).id,
  };
}
export { activeRoot } from "../../domain/workspace";
