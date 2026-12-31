import { agentLabel } from "../domain/agent-identity";
import { terminalStates, type Task } from "../domain/types";
import { t } from "../i18n/core";
import type { DelegationContext, message } from "./delegation";
import { evaluateTaskOutcome } from "./delegation-routing";
import { decideFinding, fixRequest, type Finding } from "./review";
import { latestReview } from "./delegation-review";

interface FindingDecision {
  reviewId: string;
  findingId: string;
  action: "fix" | "invalidate";
}

export async function decideIndependentReviewFinding(
  coordinator: DelegationContext,
  decision: FindingDecision,
  sendMessage: typeof message,
): Promise<void> {
  const { reviewId, findingId, action } = decision;
  if (action !== "fix" && action !== "invalidate")
    throw new Error(t("review.notFound"));
  const task = coordinator.tasks.find((candidate) => candidate.id === reviewId);
  if (
    !task?.review ||
    latestReview(coordinator, task.review.reviewTarget, task.rootId)?.id !==
      task.id
  )
    throw new Error(t("review.notFound"));
  if (!terminalStates.includes(task.state))
    throw new Error(t("review.running"));
  const findings = decideFinding(task.review.findings, findingId, action);
  task.review = { ...task.review, findings };
  coordinator.saveTask(task);
  const decidedFinding = findings.find((finding) => finding.id === findingId)!;
  if (task.review.carriedFindingIds?.includes(findingId))
    updateCarriedFinding(coordinator, task, decidedFinding);
  if (action === "fix") {
    const submission = sendFindingForRepair(
      coordinator,
      task,
      decidedFinding,
      sendMessage,
    );
    if (submission) await submission;
  }
  evaluateTaskOutcome(coordinator, task);
  const reviewed = coordinator.tasks.find(
    (candidate) => candidate.id === task.review!.reviewTarget,
  );
  if (reviewed) evaluateTaskOutcome(coordinator, reviewed);
}

function sendFindingForRepair(
  coordinator: DelegationContext,
  task: Task,
  decidedFinding: Finding,
  sendMessage: typeof message,
): Promise<boolean> | undefined {
  const reviewTarget = task.review!.reviewTarget;
  const author =
    reviewTarget === "local" ? undefined : coordinator.actors.get(reviewTarget);
  const reviewedTask = coordinator.tasks.find(
    (candidate) => candidate.id === task.review!.reviewTarget,
  );
  const root = coordinator.conversation.workspace.folders.find(
    (folder) => folder.id === task.rootId,
  );
  const location = reviewedTask?.changeSet
    ? `${agentLabel(reviewedTask)}, worktree ${reviewedTask.changeSet.worktree}, ${reviewedTask.changeSet.status}`
    : (root?.path ?? task.rootId);
  const repairRequest = fixRequest(decidedFinding, location);
  if (author?.task && !terminalStates.includes(author.task.state))
    sendMessage(coordinator, {
      from: coordinator.main.id,
      to: author.id,
      text: repairRequest,
      origin: "user",
    });
  else return coordinator.submitMessage(repairRequest);
}

function updateCarriedFinding(
  coordinator: DelegationContext,
  reviewTask: Task,
  decidedFinding: Finding,
): void {
  const earlierReviews = coordinator.tasks.filter(
    (candidate) =>
      candidate.id !== reviewTask.id &&
      candidate.review?.reviewTarget === reviewTask.review!.reviewTarget,
  );
  for (const earlier of earlierReviews) {
    if (
      !earlier.review!.findings.some(
        (finding) => finding.id === decidedFinding.id,
      ) ||
      earlier.review!.carriedFindingIds?.includes(decidedFinding.id)
    )
      continue;
    earlier.review = {
      ...earlier.review!,
      findings: earlier.review!.findings.map((finding) =>
        finding.id === decidedFinding.id
          ? { ...finding, state: decidedFinding.state }
          : finding,
      ),
    };
    coordinator.saveTask(earlier);
    evaluateTaskOutcome(coordinator, earlier);
  }
}
