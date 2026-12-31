import { integrationBlocker, recordedChecks } from "../../../../src/application/delivery-eligibility";
import {
  exhaustedLimit,
  limitReachedNotice,
} from "../../../../src/application/goal-verification";
import { terminalStates, type Task } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";

export const maxPatchLength = 64_000;

export const maxReportLength = 8000;

export async function waitForDelivery(
  core: DesktopSession,
  task: Task,
  signal: AbortSignal,
) {
  while (!core.closing) {
    signal.throwIfAborted();
    const current = await core.waitTask(core.main.id, task.id, 500);
    if (
      terminalStates.includes(current.state) ||
      current.awaitingAuthentication
    )
      return current;
  }
  throw new Error(t("core.sessionClosing"));
}

export function requireGoalBudget(core: DesktopSession, unsettledTurns = 0) {
  const goal =
    core.conversation.mode === "goal" ? core.conversation.goal : undefined;
  const limit =
    goal?.status === "active" &&
    exhaustedLimit({ ...goal, turns: goal.turns + unsettledTurns });
  if (limit) throw new Error(limitReachedNotice(limit));
}

export async function deliveryReport(
  core: DesktopSession,
  task: Task,
  signal: AbortSignal,
  reviewed: Map<string, string>,
) {
  const current = await waitForDelivery(core, task, signal);
  const summary = {
    task: current.id,
    state: current.state,
    result: current.result?.slice(0, maxReportLength),
    error: current.error,
    checks: recordedChecks(current).map(({ command, passed }) => ({
      command,
      passed,
    })),
  };
  if (!current.changeSet?.resultCommit || current.state !== "completed")
    return summary;
  while (core.reviewsStarting.has(current.rootId + ":" + current.id)) {
    signal.throwIfAborted();
    await Bun.sleep(100);
  }
  const reviewer = core.latestReview(current.id);
  const review = reviewer && (await waitForDelivery(core, reviewer, signal));
  signal.throwIfAborted();
  const report = core.review(core.main.id, current.id);
  const complete = !!report.diff && report.diff.length <= maxPatchLength;
  const canApply = complete && !integrationBlocker(current, review, core.reviewDeliveries)
    && !report.reviewing && !report.findings?.length;
  if (canApply) reviewed.set(current.id, report.revision);
  return {
    ...summary,
    revision: report.revision,
    diff: report.diff?.slice(0, maxPatchLength),
    canApply,
    findings: report.findings,
    review: review?.state,
  };
}
