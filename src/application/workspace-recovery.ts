import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import type { Checkpoint, CheckpointRestore } from "../ports/change-integration";
import type { RootFolder } from "../domain/types";
import { errorMessage } from "../domain/types";
import { type WorkspaceIntegrationContext } from "./workspace-integration";

function checkpointRoot(
  coordinator: WorkspaceIntegrationContext,
  rootId: string,
): RootFolder {
  const root = coordinator.conversation.workspace.folders.find(
    (root) => root.id === rootId,
  );
  if (!root?.available) throw new Error(t("core.folderUnavailable"));
  return root;
}

export async function listCheckpoints(
  coordinator: WorkspaceIntegrationContext,
  rootId = coordinator.conversation.workspace.activeRootId,
): Promise<Checkpoint[]> {
  const root = checkpointRoot(coordinator, rootId);
  return root.repository
    ? coordinator.changes.listCheckpoints(root.repository, coordinator.conversation.id)
    : [];
}

function isWorkInProgress(coordinator: WorkspaceIntegrationContext) {
  if (coordinator.restoring || coordinator.main.busy) return true;
  return coordinator.switching || coordinator.closing || !!coordinator.applying.size;
}

export async function restoreCheckpoint(
  coordinator: WorkspaceIntegrationContext,
  ref: string,
  rootId = coordinator.conversation.workspace.activeRootId,
): Promise<CheckpointRestore> {
  if (isWorkInProgress(coordinator))
    throw new Error(t("core.processRunning"));
  if (coordinator.main.state === "unknown")
    throw new Error(t("core.reconcileBeforeRun"));
  if (coordinator.conversation.mode === "plan")
    throw new Error(t("changes.restoreNotInPlan"));
  const root = checkpointRoot(coordinator, rootId);
  if (!root.repository) throw new Error(t("changes.checkpointNeedsGit"));
  coordinator.restoring = true;
  const principalOperation = `principal:${coordinator.conversation.id}`;
  coordinator.store.saveOperation(principalOperation, {
    status: "running",
    checkpoint: ref,
  });
  const restore = coordinator.changes.restoreCheckpoint(
    root.repository,
    coordinator.conversation.id,
    ref,
    `restore:${randomUUID()}`,
  );
  coordinator.applying.add(restore);
  try {
    const restoration = await restore;
    if (restoration.status === "unknown") coordinator.main.state = "unknown";
    else coordinator.store.saveOperation(principalOperation, { status: "settled" });
    return restoration;
  } catch (error) {
    coordinator.store.saveOperation(principalOperation, {
      status: "settled-error",
      message: errorMessage(error),
    });
    throw error;
  } finally {
    coordinator.restoring = false;
    coordinator.applying.delete(restore);
    coordinator.notify();
  }
}

export async function reconcile(
  coordinator: WorkspaceIntegrationContext,
): Promise<string | undefined> {
  const lines: string[] = [];
  for (const root of coordinator.conversation.workspace.folders.filter(
    (root) => root.repository,
  )) {
    const status = await coordinator.changes.status(root.repository!).catch(() => "");
    lines.push(`${root.name}:\n${status}`);
  }
  const repositoryLineCount = lines.length;
  for (const task of coordinator.tasks.filter((task) => task.state === "unknown"))
    lines.push(
      t("core.reconcileTask", {
        id: task.id,
        worktree: task.changeSet?.worktree || t("core.noWorktree"),
        short: task.id.slice(0, 8),
      }),
    );
  const changeIds = new Set(
    coordinator.tasks.map((task) => task.changeSet?.id).filter(Boolean),
  );
  for (const operation of coordinator.store
    .operations()
    .filter(
      (operation) =>
        (changeIds.has(operation.changeId) ||
          operation.conversationId === coordinator.conversation.id) &&
        operation.status !== "applied",
    ))
    lines.push(
      t("core.reconcileOperation", {
        id: operation.changeId || operation.checkpoint,
        status: operation.status,
        count: (operation.applied || []).length,
        files: (operation.before || []).map((file: { path: string }) => file.path).join(", "),
      }),
    );
  if (coordinator.main.state !== "unknown" && lines.length === repositoryLineCount) return;
  const report = lines.join("\n");
  coordinator.log(coordinator.main, report || t("core.noGitChanges"));
  return report;
}

export async function acknowledgeReconciliation(
  coordinator: WorkspaceIntegrationContext,
): Promise<void> {
  if (coordinator.main.busy) throw new Error(t("core.processRunning"));
  if (coordinator.unclosedCandidate) {
    await coordinator.closePrincipalSession(coordinator.unclosedCandidate);
    coordinator.actors.delete(coordinator.unclosedCandidate.id);
    coordinator.unclosedCandidate = undefined;
  }
  await coordinator.closePrincipalSession(coordinator.main);
  coordinator.main.state = "idle";
  coordinator.store.saveOperation(`principal:${coordinator.conversation.id}`, {
    status: "reconciled-by-user",
  });
  coordinator.notice = t("core.reconciled");
  coordinator.notify();
}
