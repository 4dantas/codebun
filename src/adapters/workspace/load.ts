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
import type { Workspace, RootFolder } from "../../domain/types";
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
  const folders: { path: string; name?: string }[] = [];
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

export async function loadWorkspace(
  input: string,
  options: { allowUnavailable?: boolean; focus?: string; additionalFolders?: (workspaceId: string) => string[] } = {},
): Promise<Workspace> {
  const source = await canonical(input);
  const sourceStat = await stat(source);
  const folders: RootFolder[] = [];
  const seen = new Set<string>();
  const declaredFolders: { path: string; name?: string }[] = sourceStat.isDirectory()
    ? [{ path: source }]
    : await manifestFolders(source);
  const workspaceId = identity(source);
  const extraFolders = options.additionalFolders?.(workspaceId) ?? [];
  for (const entry of [...declaredFolders, ...extraFolders.map((path) => ({ path, name: undefined }))]) {
    const folder = await readWorkspaceFolder(entry.path, entry.name);
    if (seen.has(folder.id)) continue;
    seen.add(folder.id);
    folders.push(folder);
  }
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
    source: sourceStat.isFile() ? source : undefined,
    folders,
    activeRootId: (active || folders[0]!).id,
  };
}
export { activeRoot } from "../../domain/workspace";
export async function findWorkspaces(cwd: string, parent = true): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const found: string[] = [];
  for (const dir of new Set(parent ? [cwd, dirname(cwd)] : [cwd])) {
    for (const name of await readdir(dir).catch(() => []))
      if (name.endsWith(".code-workspace")) found.push(resolve(dir, name));
  }
  return found;
}
export async function enclosingWorkspace(folder: string) {
  const dir = await canonical(folder);
  if (!(await stat(dir).catch(() => undefined))?.isDirectory()) return undefined;
  const logical = resolve(folder);
  let levels = new Set([logical, dir]);
  const visited = new Set<string>();
  while (levels.size) {
    const found = new Set<string>();
    const parents = new Set<string>();
    for (const level of levels) {
      if (visited.has(level)) continue;
      visited.add(level);
      const directory = await stat(level).catch(() => undefined);
      if (!directory || (process.platform !== "win32" && (directory.mode & 0o002) !== 0)) continue;
      const parent = dirname(level);
      if (parent !== level && !visited.has(parent)) parents.add(parent);
      for (const file of await findWorkspaces(level, false)) {
        const real = await canonical(file);
        if (found.has(real)) continue;
        const folders = await manifestFolders(real).catch(() => undefined);
        if (!folders) continue;
        const roots = await Promise.all(folders.map((item) => canonical(item.path)));
        const containsLaunch = roots.some((root) => within(dir, root));
        const isContainer = (level === dir || level === logical) && roots.every((root) => within(root, dir));
        if (containsLaunch || isContainer) found.add(real);
      }
    }
    if (found.size) return found.size === 1 ? [...found][0] : undefined;
    levels = parents;
  }
}
