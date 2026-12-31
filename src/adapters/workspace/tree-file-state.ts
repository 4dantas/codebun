import { lstat, readFile, readlink } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { t } from "../../i18n/core";
import { within } from "./load";

export interface FileState {
  path: string;
  hash: string;
  mode?: number;
  kind: "file" | "symlink" | "directory" | "missing";
  content?: string;
}
export async function fileState(
  root: string,
  path: string,
  replacedPaths?: Set<string>,
): Promise<FileState> {
  const absolutePath = resolve(root, path);
  if (
    !within(absolutePath, root) ||
    path.split("/").some((part) => part.toLowerCase() === ".git")
  )
    throw new Error(t("changes.invalidPath"));
  let parent = dirname(absolutePath);
  while (parent !== root) {
    const parentStat = await lstat(parent).catch(() => null);
    if (parentStat?.isSymbolicLink()) {
      if (replacedPaths?.has(relative(root, parent)))
        return { path, hash: "missing", kind: "missing" };
      throw new Error(t("changes.symlinkDir", { path }));
    }
    parent = dirname(parent);
  }
  const pathStat = await lstat(absolutePath).catch(() => null);
  if (!pathStat) return { path, hash: "missing", kind: "missing" };
  if (pathStat.isDirectory())
    return {
      path,
      hash: "directory",
      kind: "directory",
      mode: pathStat.mode & 0o777,
    };
  const bytes = pathStat.isSymbolicLink()
    ? Buffer.from(await readlink(absolutePath))
    : pathStat.isFile()
      ? await readFile(absolutePath)
      : null;
  if (!bytes) throw new Error(t("changes.unsupportedType", { path }));
  return {
    path,
    hash: createHash("sha256")
      .update(bytes)
      .update(String(pathStat.mode & 0o777))
      .digest("hex"),
    kind: pathStat.isSymbolicLink() ? "symlink" : "file",
    mode: pathStat.mode & 0o777,
    content: bytes.toString("base64"),
  };
}
