import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { t } from "../../../../src/i18n/core";
import { git, run } from "../../../../src/adapters/process/process";

const maxProjectBytes = 16 * 1024 * 1024;
const maxProjectFiles = 12000;
const maxNewFileBytes = 1024 * 1024;
const attachmentsFolder = ".codebun-attachments";
const withoutAttachments = `--exclude=${attachmentsFolder}/*`;
const protectedName =
  /^(?:\.git|\.ssh|\.codex|\.claude|\.docker|\.kube|\.aws|\.gnupg|\.netrc|\.npmrc|\.env(?:\..*)?|id_(?:rsa|ecdsa|ed25519)|credentials(?:\..*)?|.*\.(?:pem|key|pfx|p12))$/i;

export function isProjectFile(path: string) {
  return (
    path.length > 0 &&
    path !== "__proto__" &&
    !/[\\:\x00-\x1f]/.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          !!part && part !== "." && part !== ".." && !protectedName.test(part),
      )
  );
}

function isReservedForAttachments(path: string) {
  return path === attachmentsFolder || path.startsWith(attachmentsFolder + "/");
}

async function readRegularFile(root: string, path: string, limit: number) {
  const absolute = resolve(root, path);
  const metadata = await lstat(absolute).catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (!metadata || metadata.isDirectory()) return;
  if (!metadata.isFile() || (await realpath(absolute)) !== absolute)
    throw new Error("Invalid project file");
  if (metadata.size > limit) throw new Error(t("execution.projectTooLarge"));
  const descriptor = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    return await descriptor.readFile();
  } finally {
    await descriptor.close();
  }
}

const gitFatalExitCode = 128;

async function findRepositoryRoot(root: string, signal: AbortSignal) {
  const discovery = await run(["git", "rev-parse", "--show-toplevel"], {
    cwd: root,
    env: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    signal,
  });
  if (
    discovery.code === gitFatalExitCode &&
    discovery.stderr.startsWith("fatal: not a git repository (or any ")
  )
    return undefined;
  if (discovery.code !== 0 || discovery.timedOut || discovery.truncated)
    throw new Error(
      discovery.stderr.trim() || "Could not locate the Git repository",
    );
  return discovery.stdout.toString().replace(/\r?\n$/, "");
}

function requireRepositoryRoot(root: string, repository: string | undefined) {
  if (root !== repository) throw new Error(t("execution.needsProjectRoot"));
}

interface SnapshotOptions {
  editing?: boolean;
  origin?: string;
}

export interface ProjectSnapshot {
  files: Record<string, string>;
  omitted: string[];
}

async function listGitFiles(cwd: string, options: string[]) {
  const listing = await git(cwd, ["ls-files", "-z", ...options, "--", "."]);
  return listing.toString().split("\0").filter(Boolean);
}

async function listTrackedFiles(cwd: string) {
  const records = await listGitFiles(cwd, ["--stage"]);
  return records
    .filter((record) => record.startsWith("100"))
    .map((record) => record.slice(record.indexOf("\t") + 1));
}

function listNewFiles(cwd: string) {
  return listGitFiles(cwd, ["--others", "--exclude-standard"]);
}

function measureSnapshot(files: Record<string, string>) {
  const contents = Object.values(files);
  const bytes = contents.reduce(
    (total, encoded) => total + Buffer.byteLength(encoded, "base64"),
    0,
  );
  return {
    bytes: maxProjectBytes - bytes,
    files: maxProjectFiles - contents.length,
  };
}

export async function snapshotFiles(
  cwd: string,
  signal: AbortSignal,
  { editing, origin }: SnapshotOptions = {},
): Promise<ProjectSnapshot | undefined> {
  const root = await realpath(cwd);
  const repository = await findRepositoryRoot(root, signal);
  if (repository === undefined) return undefined;
  if (editing) requireRepositoryRoot(root, repository);
  const tracked = await listTrackedFiles(origin ?? root);
  const files = await readTrackedFiles(root, new Set(tracked), signal);
  const sources = new Set([root, origin ?? root]);
  const listings = await Promise.all([...sources].map(listNewFiles));
  const omitted = await addNewFiles(
    root,
    files,
    new Set(listings.flat()),
    signal,
  );
  return { files, omitted };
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

async function readAttachment(path: string, limit: number) {
  try {
    if ((await lstat(path)).isSymbolicLink()) return undefined;
    const source = await realpath(path);
    if (source.split(/[\\/]/).some((part) => protectedName.test(part)))
      return undefined;
    const contents = await readRegularFile(source, source, limit);
    return contents && contents.length <= limit ? contents : undefined;
  } catch {
    return undefined;
  }
}

export async function addAttachments(
  files: Record<string, string>,
  paths: string[],
  projectRoot: string,
) {
  const copies = new Map<string, string | undefined>();
  const remaining = measureSnapshot(files);
  for (const [index, path] of paths.entries()) {
    const projectPath = relative(projectRoot, path);
    if (Object.hasOwn(files, projectPath)) {
      copies.set(path, projectPath);
      continue;
    }
    const destination = `${attachmentsFolder}/${index + 1}-${basename(path)}`;
    const contents =
      isProjectFile(destination) && remaining.files > 0
        ? await readAttachment(path, remaining.bytes)
        : undefined;
    if (contents) {
      remaining.bytes -= contents.length;
      remaining.files--;
      files[destination] = contents.toString("base64");
    }
    copies.set(path, contents && destination);
  }
  return copies;
}

async function inspectPatch(cwd: string, patch: string) {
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

function parentFolders(path: string) {
  const parts = path.split("/");
  return parts.slice(1).map((_, depth) => parts.slice(0, depth + 1).join("/"));
}

async function requireRoomForPatchedFile(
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
