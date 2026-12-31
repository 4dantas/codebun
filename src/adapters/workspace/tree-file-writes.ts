import { chmod, mkdir, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { t } from "../../i18n/core";
import { fileState, type FileState } from "./tree-file-state";

export function orderFileChanges<T extends FileState>(files: T[], originalStates: FileState[]) {
  return files
    .map((file, index) => ({ file, original: originalStates[index]! }))
    .sort((left, right) => {
      const isLeftDeletion = left.file.kind === "missing";
      const isRightDeletion = right.file.kind === "missing";
      if (isLeftDeletion !== isRightDeletion) return isLeftDeletion ? -1 : 1;
      const depthDifference =
        left.file.path.split("/").length - right.file.path.split("/").length;
      return isLeftDeletion ? -depthDifference : depthDifference;
    });
}

export async function writeTreeEntry(repository: string, file: FileState, original: FileState): Promise<void> {
  const currentState = await fileState(repository, file.path);
  if (
    currentState.hash !== original.hash &&
    !(original.kind === "directory" && currentState.kind === "missing")
  )
    throw new Error(t("changes.fileChanged", { path: file.path }));
  const destination = resolve(repository, file.path);
  if (original.kind === "directory" && currentState.kind === "directory")
    await rmdir(destination);
  if (file.kind === "missing") {
    await rm(destination, { force: true });
    await removeEmptyParents(repository, dirname(destination));
  } else {
    await mkdir(dirname(destination), { recursive: true });
    const temporaryPath = destination + `.codebun-${randomUUID()}`;
    const mode =
      original.kind === "file" && original.mode !== undefined
        ? file.mode === 0o755
          ? original.mode | 0o111
          : original.mode & ~0o111
        : file.mode;
    if (file.kind === "symlink")
      await symlink(Buffer.from(file.content!, "base64").toString(), temporaryPath);
    else
      await writeFile(temporaryPath, Buffer.from(file.content!, "base64"), { mode });
    await rename(temporaryPath, destination);
    if (file.kind === "file") await chmod(destination, mode!);
  }
}

async function removeEmptyParents(repository: string, firstParent: string): Promise<void> {
  for (
    let parent = firstParent;
    parent !== repository;
    parent = dirname(parent)
  ) {
    try {
      await rmdir(parent);
    } catch (error) {
      if (
        ["ENOTEMPTY", "EEXIST", "ENOENT"].includes(
          (error as NodeJS.ErrnoException).code || "",
        )
      )
        break;
      throw error;
    }
  }
}
