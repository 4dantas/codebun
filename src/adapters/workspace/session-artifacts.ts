import { rm } from "node:fs/promises";
import { dirname, join, basename } from "node:path";
import type { ChangeSet, Conversation, Task } from "../../domain/types";
import { git } from "../process/process";
import { deleteCheckpoints } from "./git-checkpoints";

export interface SessionArtifactsSource {
  conversation(conversationId: string): Conversation | undefined;
  tasks(conversationId: string): Task[];
}

export function sessionGitArtifacts(store: SessionArtifactsSource, conversationId: string) {
  const changeSets = store.tasks(conversationId).flatMap((task) => task.changeSet ?? []);
  const folders = store.conversation(conversationId)?.workspace.folders ?? [];
  const repositories = new Set([
    ...folders.flatMap((folder) => folder.repository ?? []),
    ...changeSets.map((change) => change.repository),
  ]);
  return { conversationId, repositories: [...repositories], changeSets };
}

export async function removeSessionGitArtifacts(...sessions: ReturnType<typeof sessionGitArtifacts>[]) {
  for (const { conversationId, repositories, changeSets } of sessions) {
    const reportFailure = (error: unknown) => console.error(`Failed to clean up session ${conversationId}`, error);
    for (const change of changeSets) await removeDelegateWorktree(change).catch(reportFailure);
    for (const repository of repositories) await deleteCheckpoints(repository, conversationId).catch(reportFailure);
  }
}

async function removeDelegateWorktree({ id, repository, worktree }: ChangeSet) {
  if (basename(worktree) !== id) return;
  if (/^[a-f0-9-]{36}$/.test(id)) await rm(join(dirname(worktree) + ".evidence", id), { recursive: true, force: true });
  await git(repository, ["worktree", "remove", "--force", worktree]).catch(() => {});
  await rm(worktree, { recursive: true, force: true });
  await git(repository, ["update-ref", "-d", `refs/codebun/changes/${id}/result`]);
  await git(repository, ["worktree", "prune"]);
}
