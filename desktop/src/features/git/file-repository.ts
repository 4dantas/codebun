import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isInsideFolder } from "./repository-paths";
import { type GitSession, availableFolders } from "./session";

interface RequestedFile<T> {
  file: string;
  fallback: T;
}

const isAbsoluteFilePath = (file: unknown) =>
  typeof file === "string" && isAbsolute(file) && !file.includes("\0");

async function findParentInWorkspace({ context }: GitSession, path: string) {
  const folder = availableFolders(context)
    .filter((candidate) => isInsideFolder(path, candidate.path))
    .sort((shorter, longer) => longer.path.length - shorter.path.length)[0];
  if (!folder) return undefined;
  const [parent, workspaceRoot] = await Promise.all([
    realpath(dirname(path)).catch(() => undefined),
    realpath(folder.path).catch(() => undefined),
  ]);
  if (!parent || !workspaceRoot || !isInsideFolder(parent, workspaceRoot))
    return undefined;
  return parent;
}

export async function inRepositoryOf<T>(
  session: GitSession,
  { file, fallback }: RequestedFile<T>,
  work: (target: string) => Promise<T>,
): Promise<T> {
  if (!isAbsoluteFilePath(file)) return fallback;
  const path = resolve(file);
  const parent = await findParentInWorkspace(session, path);
  if (!parent) return fallback;
  const { runInFolder, root } = session.commands;
  return runInFolder(parent, async () => {
    const top = await root().catch(() => undefined);
    if (!top || !isInsideFolder(parent, top)) return fallback;
    return work(relative(top, join(parent, basename(path))).split(sep).join("/"));
  });
}
