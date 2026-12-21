import { agentLabel } from "../domain/agent-identity";
import { modelFamily } from "../domain/models/family";
import {
  terminalStates,
  type Task,
  type TurnResult,
  type Workspace,
} from "../domain/types";
import { t } from "../i18n/core";
import type { DelegationContext, message, spawn } from "./delegation";
import { evaluateTaskOutcome } from "./delegation-routing";
import { parseFindings } from "../domain/review-findings";
import {
  decideFinding,
  fixRequest,
  mergeFindings,
  reviewPrompt,
  reviewSummary,
  type Finding,
  type Review,
  type ReviewedDelta,
} from "./review";

export type ReviewTarget = { taskId: string } | { rootId: string };

interface ReviewSubject {
  reviewed: Task | undefined;
  root: Workspace["folders"][number];
  rootId: string;
  reviewTarget: string;
  previous: Task | undefined;
}

interface FindingDecision {
  reviewId: string;
  findingId: string;
  action: "fix" | "invalidate";
}

export function recordReviewResult(task: Task, turnResult: TurnResult) {
  if (!task.review || turnResult.status !== "completed") return;
  task.review = {
    ...task.review,
    isConclusive: parseFindings(turnResult.text) !== undefined,
    findings: mergeFindings(task.review.findings, turnResult.text),
  };
  task.result = reviewSummary(task.review.findings);
}

export function latestReview(
  coordinator: DelegationContext,
  reviewTarget: string,
  rootId?: string,
): Task {
  return coordinator.tasks
    .filter(
      (task) =>
        task.review?.reviewTarget === reviewTarget &&
        (reviewTarget !== "local" || task.rootId === rootId),
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
}

export async function requestIndependentReview(
  coordinator: DelegationContext,
  target: ReviewTarget,
  spawnReviewer: typeof spawn,
): Promise<Task> {
  const isLocalReview = "rootId" in target;
  const reviewed = isLocalReview
    ? undefined
    : coordinator.tasks.find((task) => task.id === target.taskId);
  if (!isLocalReview && !reviewed?.changeSet?.resultCommit)
    throw new Error(t("core.diffUnavailable"));
  const rootId = isLocalReview ? target.rootId : reviewed!.rootId;
  const root = coordinator.conversation.workspace.folders.find(
    (folder) => folder.id === rootId,
  );
  if (!root?.available) throw new Error(t("core.targetUnavailable"));
  const reviewTarget = isLocalReview ? "local" : reviewed!.id;
  const previous = latestReview(coordinator, reviewTarget, rootId);
  const claim = `${rootId}:${reviewTarget}`;
  if (
    (previous && !terminalStates.includes(previous.state)) ||
    coordinator.reviewsStarting.has(claim)
  )
    throw new Error(t("review.running"));
  coordinator.reviewsStarting.add(claim);
  try {
    return await startReview(
      coordinator,
      { reviewed, root, rootId, reviewTarget, previous },
      spawnReviewer,
    );
  } finally {
    coordinator.reviewsStarting.delete(claim);
  }
}

async function startReview(
  coordinator: DelegationContext,
  { reviewed, root, rootId, reviewTarget, previous }: ReviewSubject,
  spawnReviewer: typeof spawn,
): Promise<Task> {
  let diff: string;
  let directory: string;
  if (reviewed) {
    const change = reviewed.changeSet!;
    directory = change.worktree;
  } else {
    root.repository ??= await coordinator.changes.repositoryOf(root.path);
    if (!root.repository) throw new Error(t("core.editingNeedsGit"));
    directory = root.repository;
  }
  const completed = coordinator.tasks
    .filter(
      (task) =>
        task.state === "completed" &&
        task.rootId === rootId &&
        task.review?.reviewTarget === reviewTarget,
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const baseline = reviewed?.changeSet?.baseline;
  const round = await coordinator.changes
    .reviewChanges?.(directory, baseline, completed?.review?.revision)
    .catch((error) => {
      if (!reviewed) throw error;
      return undefined;
    });
  diff =
    round?.diff ??
    (await coordinator.changes
      .workingDiff(directory, baseline)
      .catch((error) => {
        if (!reviewed) throw error;
        return reviewed.changeSet?.patch ?? "";
      }));
  if (!diff.trim()) throw new Error(t("review.noChanges"));
  const findings = previous?.review?.findings ?? [];
  const review: Review = {
    reviewTarget,
    baseline,
    deliveryRevision: reviewed?.changeSet?.resultCommit,
    revision: round?.revision,
    delta: round?.delta?.slice(0, 80_000),
    previousReview: completed?.id,
    findings,
    ...(findings.length
      ? { carriedFindingIds: findings.map((finding) => finding.id) }
      : {}),
  };
  return spawnReviewer(
    coordinator,
    coordinator.main.id,
    {
      avoid: [reviewed?.engine ?? coordinator.main.engine],
      avoidFamilies: [
        reviewed?.model ?? coordinator.identity(coordinator.main).model,
      ]
        .filter((model): model is string => !!model)
        .map(modelFamily),
      task: "review",
      rootId,
      prompt: reviewPrompt({
        diff,
        since: !reviewed?.isolated && (coordinator.executionMode?.() ?? "standard") === "standard"
          ? reviewedDelta(completed?.review, baseline, round)
          : undefined,
        checks: reviewed?.outcome?.checks,
        directory:
          reviewed?.isolated || coordinator.executionMode?.() === "isolated"
            ? "."
            : directory,
        subject: reviewed
          ? t("review.subjectTask", { name: agentLabel(reviewed) })
          : t("review.subjectLocal", { name: root.name }),
        guide: await coordinator.readReviewGuide(
          root.path,
          root.repository,
          reviewed?.changeSet?.repository,
        ),
        report: reviewed?.result,
        previous: findings,
      }),
    },
    { review },
  );
}

function reviewedDelta(
  completed: Review | undefined,
  baseline: string | undefined,
  round: { delta?: string; revision: string } | undefined,
): ReviewedDelta | undefined {
  if (!baseline || !completed?.isConclusive || completed.baseline !== baseline) return;
  if (round?.delta === undefined) return;
  return { text: round.delta, baseline, revision: round.revision };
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
    sendMessage(
      coordinator,
      coordinator.main.id,
      author.id,
      repairRequest,
      "user",
    );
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
