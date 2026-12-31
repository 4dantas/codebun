import { t } from "../i18n/core";
import { openFindings, type Finding } from "../domain/review-findings";
import type { ChangeSet, Task } from "../domain/types";
import { terminalStates } from "../domain/types";
import { type WorkspaceIntegrationContext } from "./workspace-integration";

type ReviewFinding = Omit<Finding, "line"> & { line: number | undefined };

type ReviewProgress =
  | { reviewing?: undefined; findings?: undefined }
  | { reviewing: boolean; findings: ReviewFinding[] };

type DeliveryReview = {
  outcome?: Task["outcome"];
  integrationError?: string;
  evidence?: string[];
  history?: Task["history"];
  task: string;
  revision: string;
  result: string | undefined;
  diff: string | undefined;
  repository: string;
  worktreeFinishLog?: string;
  didWorktreeFinishFail?: boolean;
  status: ChangeSet["status"];
} & ReviewProgress;

export function review(
  coordinator: WorkspaceIntegrationContext,
  actorId: string,
  taskId: string,
): DeliveryReview {
  const actor = coordinator.requireActor(actorId);
  if (actor !== coordinator.main) throw new Error(t("core.reviewOnlyPrincipal"));
  const task = coordinator.tasks.find((candidate) => candidate.id === taskId);
  if (task?.awaitingAuthentication) throw new Error(t("core.taskAwaitsLogin"));
  if (!task?.changeSet?.resultCommit)
    throw new Error(t("core.diffUnavailable"));
  coordinator.reviews.set(task.id, task.changeSet.resultCommit);
  return {
    task: task.id,
    revision: task.changeSet.resultCommit,
    outcome: task.outcome,
    integrationError: task.changeSet.error,
    history: task.history,
    evidence: task.changeSet.evidence,
    result: task.result,
    diff: task.changeSet.patch,
    repository: task.changeSet.repository,
    status: task.changeSet.status,
    worktreeFinishLog: task.changeSet.worktreeFinishLog,
    didWorktreeFinishFail: task.changeSet.didWorktreeFinishFail,
    ...reviewOf(coordinator, task.id),
  };
}

function reviewOf(
  coordinator: WorkspaceIntegrationContext,
  taskId: string,
): ReviewProgress {
  const review = coordinator.latestReview(taskId);
  if (!review?.review) return {};
  return {
    reviewing: !terminalStates.includes(review.state),
    findings: openFindings(review.review.findings).map(
      ({ id, severity, file, line, title, explanation, state }) => ({
        id,
        severity,
        file,
        line,
        title,
        explanation,
        state,
      }),
    ),
  };
}
