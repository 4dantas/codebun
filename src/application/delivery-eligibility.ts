import { openFindings } from "../domain/review-findings";
import { terminalStates, type Task } from "../domain/types";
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
  if (reviewer && !terminalStates.includes(reviewer.state))
    return t("review.running");
  if (requiresReview && change.patch?.trim() && reviewer?.state !== "completed")
    return t("review.required");
  if (
    reviewer?.review?.deliveryRevision &&
    reviewer.review.deliveryRevision !== change.resultCommit
  )
    return t("review.required");
  const findings = openFindings(reviewer?.review?.findings ?? []);
  if (findings.length) return t("review.summary", { count: findings.length });
  const failed = recordedChecks(task).find((check) => check.passed !== true);
  if (failed) return t("goal.failedCheck", { command: failed.command });
  if (change.didWorktreeFinishFail)
    return t("goal.failedCheck", { command: "runOnFinish" });
  if (task.outcome?.revision && task.outcome.revision !== change.resultCommit)
    return t("core.reviewBeforeApply");
}
