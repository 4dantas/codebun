import { realpath } from "node:fs/promises";
import { t } from "../../../../src/i18n/core";
import {
  maxProjectBytes,
  maxProjectFiles,
  isProjectFile,
  isReservedForAttachments,
  readRegularFile,
  measureSnapshot,
} from "./project-files";
import { findRepositoryRoot, requireRepositoryRoot, listTrackedFiles, listNewFiles } from "./project-repository";
export { addAttachments } from "./project-attachments";
export { applyIsolatedPatch } from "./project-patch";
export { isProjectFile } from "./project-files";
const maxNewFileBytes = 1024 * 1024;

interface SnapshotOptions {
  excludes?: (path: string) => boolean;
  editing?: boolean;
  origin?: string;
}

export interface ProjectSnapshot {
  files: Record<string, string>;
  omitted: string[];
}

export async function snapshotFiles(
  cwd: string,
  signal: AbortSignal,
  { editing, origin, excludes = () => false }: SnapshotOptions = {},
): Promise<ProjectSnapshot | undefined> {
  const root = await realpath(cwd);
  const repository = await findRepositoryRoot(root, signal);
  if (repository === undefined) return undefined;
  if (editing) requireRepositoryRoot(root, repository);
  const tracked = await listTrackedFiles(origin ?? root);
  const files = await readTrackedFiles(root, new Set(tracked.filter((path) => !excludes(path))), signal);
  const sources = new Set([root, origin ?? root]);
  const listings = await Promise.all([...sources].map(listNewFiles));
  const newFiles = listings.flat();
  const omitted = await addNewFiles(
    root,
    files,
    new Set(newFiles.filter((path) => !excludes(path))),
    signal,
  );
  return { files, omitted: [...omitted, ...newFiles.filter(excludes)] };
}

async function readTrackedFiles(
  root: string,
  paths: Set<string>,
  signal: AbortSignal,
) {
  const files: Record<string, string> = Object.create(null);
  let remaining = maxProjectBytes;
  let count = 0;
  for (const path of paths) {
    signal.throwIfAborted();
    if (!isProjectFile(path) || isReservedForAttachments(path)) continue;
    if (++count > maxProjectFiles) throw new Error(t("execution.tooManyFiles"));
    const contents = await readRegularFile(root, path, remaining);
    if (!contents) continue;
    if (contents.length > remaining)
      throw new Error(t("execution.projectTooLarge"));
    remaining -= contents.length;
    files[path] = contents.toString("base64");
  }
  return files;
}

const sourcePath =
  /(?:\.(?:[cm]?[jt]sx?|rs|py|rb|go|java|kt|cs|[ch](pp)?|swift|sql|json|toml|sh|lock|ya?ml|vue|svelte|css|html)|(?:^|\/)(?:Dockerfile|Makefile|Containerfile))$/i;

export function inspectSnapshot(
  snapshot: ProjectSnapshot,
  required: string[],
  request: string,
) {
  const missing = new Set(
    required.filter((path) => !Object.hasOwn(snapshot.files, path)),
  );
  for (const path of snapshot.omitted) {
    if (
      isProjectFile(path) &&
      (sourcePath.test(path) || request.includes(path))
    )
      missing.add(path);
  }
  if (missing.size)
    throw new Error(
      t("execution.incomplete", {
        count: missing.size,
        paths: [...missing].slice(0, 4).join(", "),
      }),
    );
  return maxProjectBytes - measureSnapshot(snapshot.files).bytes;
}

async function addNewFiles(
  root: string,
  files: Record<string, string>,
  paths: Set<string>,
  signal: AbortSignal,
) {
  const omitted: string[] = [];
  const remaining = measureSnapshot(files);
  const ordered = [...paths].sort(
    (left, right) =>
      Number(sourcePath.test(right)) - Number(sourcePath.test(left)),
  );
  for (const path of ordered) {
    signal.throwIfAborted();
    if (Object.hasOwn(files, path) || isReservedForAttachments(path)) continue;
    const limit = Math.min(maxNewFileBytes, remaining.bytes);
    const canSend = isProjectFile(path) && remaining.files > 0;
    const contents = canSend
      ? await readRegularFile(root, path, limit).catch(() => null)
      : null;
    if (contents === undefined) continue;
    if (!contents || contents.length > limit) {
      omitted.push(path);
      continue;
    }
    remaining.bytes -= contents.length;
    remaining.files--;
    files[path] = contents.toString("base64");
  }
  return omitted;
}
