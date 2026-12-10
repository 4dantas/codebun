import { git } from "../process/process";
import type { Checkpoint, CheckpointRestore } from "../../ports/change-integration";
import type { OperationJournal } from "../../ports/persistence";
import { t } from "../../i18n/core";
import { applyTree, serializeRepositoryOperation } from "./git-tree-application";
import { diffWithoutExternalDrivers, gitText, snapshot } from "./git-snapshot";

function checkpointPrefix(conversationId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(conversationId))
    throw new Error(t("changes.invalidCheckpoint"));
  return `refs/codebun/checkpoints/${conversationId}/`;
}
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
  return output
    .split("\n")
    .flatMap((line) => {
      const [ref, commit, createdAt] = line.split("\0");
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
  return bytes.includes(0) ? null : bytes.toString("utf8");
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
export function reviewCheckpoint(repository: string, conversationId: string, ref: string): Promise<string> {
  return serializeRepositoryOperation(repository, async () => {
    const checkpoint = (await listCheckpoints(repository, conversationId)).find((checkpoint) => checkpoint.ref === ref);
    if (!checkpoint) throw new Error(t("changes.invalidCheckpoint"));
    const current = await snapshot(repository);
    return diffWithoutExternalDrivers(repository, checkpoint.commit, current);
  });
}
export function restoreCheckpoint(
  repository: string,
  conversationId: string,
  ref: string,
  store: OperationJournal,
  operationId: string,
): Promise<CheckpointRestore> {
  return serializeRepositoryOperation(repository, async () => {
    const previousOperation = store.operation(operationId);
    if (previousOperation) {
      if (
        previousOperation.status === "applied" &&
        previousOperation.repository === repository &&
        previousOperation.conversationId === conversationId &&
        previousOperation.checkpoint === ref &&
        previousOperation.backup
      )
        return { status: "applied", backup: previousOperation.backup };
      throw new Error(t("changes.alreadyStarted"));
    }
    const target = (await listCheckpoints(repository, conversationId)).find(
      (checkpoint) => checkpoint.ref === ref,
    );
    if (!target) throw new Error(t("changes.invalidCheckpoint"));
    const backup = await createCheckpointWithRepositoryLock(repository, conversationId);
    const result = await applyTree(
      repository,
      backup.commit,
      target.commit,
      store,
      operationId,
      {
        conversationId,
        checkpoint: ref,
        backup,
      },
    );
    return { ...result, backup };
  });
}
