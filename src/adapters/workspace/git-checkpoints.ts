import { git } from "../process/process";
import type { Checkpoint, CheckpointRestore } from "../../ports/change-integration";
import type { OperationJournal } from "../../ports/persistence";
import { t } from "../../i18n/core";
import { errorMessage } from "../../domain/types";
import { decodeFileText } from "./text-format";
import { applyTree, serializeRepositoryOperation } from "./git-tree-application";
import { diffBytesWithoutExternalDrivers, gitText, snapshot } from "./git-snapshot";
import { decodeReviewPatch } from "./review-patch";

function checkpointPrefix(conversationId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(conversationId))
    throw new Error(t("changes.invalidCheckpoint"));
  return `refs/codebun/checkpoints/${conversationId}/`;
}
const restoreMarker = (conversationId: string) => `${checkpointPrefix(conversationId)}restored`;
export async function listCheckpoints(
  repository: string,
  conversationId: string,
): Promise<Checkpoint[]> {
  const prefix = checkpointPrefix(conversationId);
  const output = await gitText(repository, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(committerdate:iso-strict)",
    prefix,
  ]);
  const lines = output.split("\n").map((line) => line.split("\0"));
  const restoreBackupCommit = lines.find(([ref]) => ref === restoreMarker(conversationId))?.[1];
  const checkpoints = lines
    .flatMap(([ref, commit, createdAt]) => {
      const suffix = ref?.slice(prefix.length);
      return ref?.startsWith(prefix) && suffix && /^[1-9][0-9]*$/.test(suffix)
        ? [
            {
              ref,
              number: Number(suffix),
              commit: commit!,
              createdAt: createdAt!,
            },
          ]
        : [];
    })
    .sort((left, right) => right.number - left.number);
  const restoreBackup = checkpoints.find((checkpoint) => checkpoint.commit === restoreBackupCommit);
  return checkpoints.map((checkpoint) =>
    checkpoint === restoreBackup ? { ...checkpoint, undoesRestore: true } : checkpoint,
  );
}
const rememberRestore = (repository: string, conversationId: string, backup: Checkpoint) =>
  git(repository, ["update-ref", restoreMarker(conversationId), backup.commit]);
const forgetRestore = (repository: string, conversationId: string) =>
  git(repository, ["update-ref", "-d", restoreMarker(conversationId)]);
export function deleteCheckpoints(repository: string, conversationId: string): Promise<void> {
  return serializeRepositoryOperation(repository, async () => {
    const refs = await gitText(repository, ["for-each-ref", "--format=%(refname)", checkpointPrefix(conversationId)]);
    for (const ref of refs.split("\n").filter(Boolean)) await git(repository, ["update-ref", "-d", ref]);
  });
}
const blobAt = async (repository: string, commit: string, file: string) =>
  (await gitText(repository, ["ls-tree", commit, "--", `:(literal)${file}`])).split(/\s+/)[2];

export async function checkpointFileRounds(repository: string, conversationId: string, file: string): Promise<Checkpoint[]> {
  const checkpoints = await listCheckpoints(repository, conversationId);
  if (!checkpoints.length) return [];
  const blobs = await Promise.all(checkpoints.map((checkpoint) => blobAt(repository, checkpoint.commit, file)));
  const workspaceBlob = await gitText(repository, ["hash-object", "--", file]).catch(() => undefined);
  return checkpoints.filter((_, at) => blobs[at] && blobs[at] !== (at ? blobs[at - 1] : workspaceBlob));
}

export async function readCheckpointFile(repository: string, conversationId: string, ref: string, file: string): Promise<string | null> {
  const checkpoint = (await listCheckpoints(repository, conversationId)).find((checkpoint) => checkpoint.ref === ref);
  if (!checkpoint) return null;
  const blob = await blobAt(repository, checkpoint.commit, file);
  if (!blob || Number(await gitText(repository, ["cat-file", "-s", blob])) > 256 * 1024) return null;
  const bytes = await git(repository, ["cat-file", "--filters", `--path=${file}`, blob]);
  return bytes.includes(0) ? null : decodeFileText(bytes).text;
}
async function createCheckpointWithRepositoryLock(
  repository: string,
  conversationId: string,
): Promise<Checkpoint> {
  const prefix = checkpointPrefix(conversationId);
  const checkpoints = await listCheckpoints(repository, conversationId);
  const number = (checkpoints[0]?.number || 0) + 1;
  const ref = `${prefix}${number}`;
  const commit = await snapshot(repository);
  await git(repository, ["update-ref", ref, commit, ""]);
  for (const old of checkpoints.slice(49))
    await git(repository, ["update-ref", "-d", old.ref, old.commit]);
  const createdAt = await gitText(repository, ["show", "-s", "--format=%cI", commit]);
  return { ref, number, commit, createdAt };
}
export function createCheckpoint(
  repository: string,
  conversationId: string,
): Promise<Checkpoint> {
  return serializeRepositoryOperation(repository, () => createCheckpointWithRepositoryLock(repository, conversationId));
}
export function reviewCheckpoint(repository: string, conversationId: string, ref: string) {
  return serializeRepositoryOperation(repository, async () => {
    const checkpoint = (await listCheckpoints(repository, conversationId)).find((checkpoint) => checkpoint.ref === ref);
    if (!checkpoint) throw new Error(t("changes.invalidCheckpoint"));
    const current = await snapshot(repository);
    return decodeReviewPatch(await diffBytesWithoutExternalDrivers(repository, checkpoint.commit, current));
  });
}
interface RestoreRequest {
  repository: string;
  conversationId: string;
  ref: string;
  store: OperationJournal;
  operationId: string;
}

function repeatRestore(
  previousOperation: any,
  { repository, conversationId, ref }: RestoreRequest,
): CheckpointRestore {
  const isSameRequest =
    previousOperation.repository === repository &&
    previousOperation.conversationId === conversationId &&
    previousOperation.checkpoint === ref;
  if (previousOperation.status === "applied" && isSameRequest && previousOperation.backup)
    return { status: "applied", backup: previousOperation.backup };
  throw new Error(t("changes.alreadyStarted"));
}

async function markRestore(
  { repository, conversationId }: RestoreRequest,
  target: Checkpoint,
  backup: Checkpoint,
) {
  try {
    if (!target.undoesRestore) await rememberRestore(repository, conversationId, backup);
  } catch (error) {
    return t("changes.restoreMarkerNotSaved", { backup: backup.ref, reason: errorMessage(error) });
  }
}

async function restoreWithRepositoryLock(request: RestoreRequest): Promise<CheckpointRestore> {
  const { repository, conversationId, ref, store, operationId } = request;
  const previousOperation = store.operation(operationId);
  if (previousOperation) return repeatRestore(previousOperation, request);
  const checkpoints = await listCheckpoints(repository, conversationId);
  const target = checkpoints.find((checkpoint) => checkpoint.ref === ref);
  const previousBackup = checkpoints.find((checkpoint) => checkpoint.undoesRestore);
  if (!target) throw new Error(t("changes.invalidCheckpoint"));
  const backup = await createCheckpointWithRepositoryLock(repository, conversationId);
  if (previousBackup) await forgetRestore(repository, conversationId);
  const result = await applyTree(
    { repository, currentRevision: backup.commit, targetTree: target.commit },
    { store, operationId, metadata: { conversationId, checkpoint: ref, backup } },
  );
  if (result.status !== "applied") {
    if (previousBackup) await rememberRestore(repository, conversationId, previousBackup).catch(() => {});
    return { ...result, backup };
  }
  const warning = await markRestore(request, target, backup);
  return warning === undefined ? { ...result, backup } : { ...result, backup, warning };
}

export function restoreCheckpoint(
  request: RestoreRequest,
): Promise<CheckpointRestore> {
  return serializeRepositoryOperation(request.repository, () => restoreWithRepositoryLock(request));
}
