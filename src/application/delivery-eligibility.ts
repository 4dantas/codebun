import { openFindings } from "../domain/review-findings";
import { terminalStates, type ChangeSet, type Task } from "../domain/types";
import { t } from "../i18n/core";

export function recordedChecks(task: Task) {
  return (
    task.outcome?.checks ?? [
      ...(task.remoteChecks ?? []),
      ...(task.changeSet?.finishChecks ?? []),
    ]
  );
}

export function integrationBlocker(
  task: Task,
  reviewer: Task | undefined,
  requiresReview: boolean,
) {
  const change = task.changeSet;
  if (task.state !== "completed" || !change?.resultCommit || task.escalatedTo)
    return t("core.reviewBeforeApply");
  return reviewBlocker(change, reviewer, requiresReview) ?? verificationBlocker(task, change);
}

function reviewBlocker(change: ChangeSet, reviewer: Task | undefined, requiresReview: boolean) {
  if (reviewer && !terminalStates.includes(reviewer.state))
    return t("review.running");
  if (isReviewMissing(change, reviewer, requiresReview)) return t("review.required");
  const findings = openFindings(reviewer?.review?.findings ?? []);
  if (findings.length) return t("review.summary", { count: findings.length });
}

function isReviewMissing(change: ChangeSet, reviewer: Task | undefined, requiresReview: boolean) {
  if (requiresReview && change.patch?.trim() && reviewer?.state !== "completed") return true;
  const reviewedRevision = reviewer?.review?.deliveryRevision;
  return !!reviewedRevision && reviewedRevision !== change.resultCommit;
}

function verificationBlocker(task: Task, change: ChangeSet) {
  const failed = recordedChecks(task).find((check) => check.passed !== true);
  if (failed) return t("goal.failedCheck", { command: failed.command });
  if (change.didWorktreeFinishFail)
    return t("goal.failedCheck", { command: "runOnFinish" });
  if (task.outcome?.revision && task.outcome.revision !== change.resultCommit)
    return t("core.reviewBeforeApply");
}
