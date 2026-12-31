import type { Checkpoint } from "../../ports/change-integration";
import type { OperationJournal } from "../../ports/persistence";
import { t } from "../../i18n/core";
import { gitText, snapshot } from "./git-snapshot";
import { inspectTreeChanges, readChangedTreeEntries } from "./tree-changes";
import { fileState } from "./tree-file-state";
import { orderFileChanges, writeTreeEntry } from "./tree-file-writes";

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
interface TreeTarget {
  repository: string;
  currentRevision: string;
  targetTree: string;
}

interface TreeJournal {
  store: OperationJournal;
  operationId: string;
  metadata: {
    changeId?: string;
    conversationId?: string;
    checkpoint?: string;
    backup?: Checkpoint;
  };
}

export async function applyTree(
  { repository, currentRevision, targetTree }: TreeTarget,
  { store, operationId, metadata }: TreeJournal,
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
    const { files, shadowed } = await inspectTreeChanges({ repository, currentTree, targetTree }, entries, originalStates);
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
