import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Checkpoint } from "../../ports/change-integration";
import type { OperationJournal } from "../../ports/persistence";
import { git } from "../process/process";
import { t } from "../../i18n/core";
import { gitText, snapshot } from "./git-snapshot";
import { within } from "./load";

interface FileState {
  path: string;
  hash: string;
  mode?: number;
  kind: "file" | "symlink" | "directory" | "missing";
  content?: string;
}
async function fileState(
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
const workspaceOperations = new Map<string, Promise<void>>();
export async function serializeRepositoryOperation<T>(
  repository: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previousOperation = workspaceOperations.get(repository) || Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolveLock) => (release = resolveLock));
  const pendingOperation = previousOperation.then(() => held);
  workspaceOperations.set(repository, pendingOperation);
  await previousOperation;
  try {
    return await operation();
  } finally {
    release();
    if (workspaceOperations.get(repository) === pendingOperation)
      workspaceOperations.delete(repository);
  }
}

type TreeApplicationResult = {
  status: "applied" | "conflict" | "unknown";
  error?: string;
};
async function pathsOutsideSparseCheckout(repository: string): Promise<Set<string>> {
  const indexEntries = (await git(repository, ["ls-files", "-z", "-t"])).toString();
  return new Set(
    indexEntries
      .split("\0")
      .filter((line) => line.startsWith("S "))
      .map((line) => line.slice(2)),
  );
}
export async function applyTree(
  repository: string,
  currentRevision: string,
  targetTree: string,
  store: OperationJournal,
  operationId: string,
  metadata: {
    changeId?: string;
    conversationId?: string;
    checkpoint?: string;
    backup?: Checkpoint;
  },
): Promise<TreeApplicationResult> {
  try {
    const currentTree = await gitText(repository, [
      "rev-parse",
      `${currentRevision}^{tree}`,
    ]);
    const entries = await readChangedTreeEntries(repository, currentTree, targetTree);
    const paths = entries.map((entry) => entry.path);
    const replacedPaths = new Set(paths);
    const originalStates = await Promise.all(
      paths.map((path) => fileState(repository, path, replacedPaths)),
    );
    const latestSnapshot = await snapshot(repository);
    if (
      (await gitText(repository, ["rev-parse", `${latestSnapshot}^{tree}`])) !==
      currentTree
    )
      return {
        status: "conflict",
        error: t("changes.repoChanged"),
      };
    const { files, shadowed } = await inspectTreeChanges(repository, currentTree, targetTree, entries, originalStates);
    if (shadowed.length)
      return {
        status: "conflict",
        error: t("changes.shadowed", { files: shadowed.join(", ") }),
      };
    const preparedChanges = orderFileChanges(files, originalStates);
    const before = preparedChanges.map(({ original }) => original);
    const orderedFiles = preparedChanges.map(({ file }) => file);
    const journalEntry = { ...metadata, repository, before, files: orderedFiles };
    store.saveOperation(operationId, { status: "applying", ...journalEntry, applied: [] });
    const applied: string[] = [];
    for (const { file, original } of preparedChanges) {
      await writeTreeEntry(repository, file, original);
      applied.push(file.path);
      store.saveOperation(operationId, { status: "applying", ...journalEntry, applied });
    }
    store.saveOperation(operationId, { status: "applied", ...journalEntry, applied });
    return { status: "applied" };
  } catch (error) {
    store.saveOperation(operationId, {
      ...metadata,
      repository,
      ...(store.operation(operationId) || {}),
      status: "unknown",
      error: String(error),
    });
    return { status: "unknown", error: String(error) };
  }
}

async function inspectTreeChanges(
  repository: string,
  currentTree: string,
  targetTree: string,
  entries: { path: string; mode: string }[],
  originalStates: FileState[],
) {
  const trackedPaths = new Set(
    (
      await git(repository, [
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        currentTree,
      ])
    )
      .toString()
      .split("\0"),
  );
  const files = await Promise.all(
    entries.map(async ({ path, mode }) => {
      if (mode === "000000")
        return { path, kind: "missing" as const, hash: "missing" };
      const bytes = await git(repository, [
        `--attr-source=${targetTree}`,
        "cat-file",
        "--filters",
        `${targetTree}:${path}`,
      ]);
      return {
        path,
        kind: mode === "120000" ? ("symlink" as const) : ("file" as const),
        mode: mode === "100755" ? 0o755 : 0o644,
        content: bytes.toString("base64"),
        hash: "",
      };
    }),
  );
  const shadowed = await findShadowedPaths(repository, originalStates, trackedPaths);
  return { files, shadowed };
}

async function readChangedTreeEntries(repository: string, currentTree: string, target: string) {
  const diffFields = (
    await git(repository, [
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      currentTree,
      target,
    ])
  )
    .toString()
    .split("\0");
  const skippedPaths = await pathsOutsideSparseCheckout(repository);
  const entries: { path: string; mode: string }[] = [];
  for (let i = 0; i + 1 < diffFields.length; i += 2) {
    const [originalMode, targetMode] = diffFields[i]!.slice(1).split(" ");
    const path = diffFields[i + 1]!;
    if (originalMode !== "160000" && targetMode !== "160000" && !skippedPaths.has(path))
      entries.push({ path, mode: targetMode! });
  }
  return entries;
}

async function findShadowedPaths(
  repository: string,
  originalStates: FileState[],
  tracked: Set<string>,
): Promise<string[]> {
  const shadowed: string[] = [];
  async function ignoredBelow(path: string): Promise<void> {
    const entries = await readdir(resolve(repository, path), {
      withFileTypes: true,
    });
    if (!entries.length) shadowed.push(path);
    for (const entry of entries) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) await ignoredBelow(child);
      else if (!tracked.has(child)) shadowed.push(child);
    }
  }
  for (const original of originalStates) {
    if (original.kind === "directory") await ignoredBelow(original.path);
    else if (original.kind !== "missing" && !tracked.has(original.path))
      shadowed.push(original.path);
  }
  return shadowed;
}

function orderFileChanges<T extends FileState>(files: T[], originalStates: FileState[]) {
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

async function writeTreeEntry(repository: string, file: FileState, original: FileState): Promise<void> {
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
