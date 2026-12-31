import { lstat, readdir, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { t } from "../../../../src/i18n/core";
import { run } from "../../../../src/adapters/process/process";
import {
  maxProjectBytes,
  attachmentsFolder,
  isProjectFile,
  readRegularFile,
} from "./project-files";
import { findRepositoryRoot, requireRepositoryRoot } from "./project-repository";

export const withoutAttachments = `--exclude=${attachmentsFolder}/*`;

export async function inspectPatch(cwd: string, patch: string) {
  const inspection = await run(["git", "apply", "--numstat", "-z", "-"], {
    cwd,
    input: patch,
  });
  if (inspection.code || inspection.truncated || inspection.timedOut)
    throw new Error(t("execution.patchUnsupported"));
  const paths = inspection.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => line.split("\t").slice(2).join("\t"));
  if (
    !paths.length ||
    paths.some((path) => !isProjectFile(path)) ||
    /^(?:rename |copy |(?:new file|new|old|deleted file) mode (?!100(?:644|755)$))/m.test(
      patch,
    )
  )
    throw new Error(t("execution.patchUnsupported"));
  return paths.filter((path) => !path.startsWith(`${attachmentsFolder}/`));
}

export function parentFolders(path: string) {
  const parts = path.split("/");
  return parts.slice(1).map((_, depth) => parts.slice(0, depth + 1).join("/"));
}

export async function requireRoomForPatchedFile(
  root: string,
  path: string,
  patched: Set<string>,
) {
  for (const folder of parentFolders(path)) {
    const ancestor = await lstat(resolve(root, folder)).catch(() => undefined);
    if (ancestor && !ancestor.isDirectory() && !patched.has(folder))
      throw new Error(t("execution.projectChanged"));
  }
  const absolute = resolve(root, path);
  const metadata = await lstat(absolute).catch(() => undefined);
  if (!metadata?.isDirectory()) return;
  const replaced = new Set(
    [...patched].flatMap((other) => [other, ...parentFolders(other)]),
  );
  for (const entry of await readdir(absolute, { recursive: true }))
    if (!replaced.has(`${path}/${entry.split(sep).join("/")}`))
      throw new Error(t("execution.projectChanged"));
}

export async function applyIsolatedPatch(
  cwd: string,
  files: Record<string, string>,
  patch: string,
  signal: AbortSignal,
) {
  const root = await realpath(cwd);
  requireRepositoryRoot(root, await findRepositoryRoot(root, signal));
  const paths = await inspectPatch(root, patch);
  if (!paths.length) return;
  const patched = new Set(paths);
  for (const path of paths) {
    await requireRoomForPatchedFile(root, path, patched);
    const current = await readRegularFile(root, path, maxProjectBytes);
    const expected = Object.hasOwn(files, path) ? files[path] : undefined;
    if (current?.toString("base64") !== expected)
      throw new Error(t("execution.projectChanged"));
  }
  signal.throwIfAborted();
  const applied = await run(
    ["git", "apply", withoutAttachments, "--whitespace=nowarn", "-"],
    {
      cwd: root,
      input: patch,
    },
  );
  if (applied.code !== 0 || applied.timedOut)
    throw new Error(t("execution.patchFailed"));
}
