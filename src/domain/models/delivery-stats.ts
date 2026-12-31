import {
  providerEngine,
  type ChangeSet,
  type Task,
  type TaskOutcome,
} from "../types";
import { checkOutput } from "./outcome-checks";
import { statsKey, type OutcomeStats, type TaskKind, type Tier } from "./types";

export type DeliverySample = Pick<Task, "task" | "model" | "engine" | "editing"> & {
  outcome?: Pick<
    TaskOutcome,
    "verdict" | "reason" | "taint" | "hasDecidedFindings"
  >;
  changeStatus?: ChangeSet["status"];
  costUsd?: number;
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export type StoredDelivery = Omit<DeliverySample, "costUsd"> & {
  id: string;
  usageByModel?: Record<string, TokenUsage>;
};

export const replacedReason = "replaced by a retry/escalation";
const reworkedShare = 0.5;

export function acceptedShare(sample: DeliverySample): number | undefined {
  const { outcome, changeStatus } = sample;
  if (!outcome) return;
  if (!sample.editing)
    return outcome.hasDecidedFindings
      ? Number(outcome.verdict === "success")
      : undefined;
  if (outcome.reason === replacedReason || changeStatus === "discarded")
    return 0;
  return changeStatus === "applied"
    ? appliedShare(outcome)
    : pendingShare(outcome.verdict);
}

function pendingShare(verdict: TaskOutcome["verdict"]): number | undefined {
  if (verdict === "success") return 1;
  return verdict === "failure" ? 0 : undefined;
}

function appliedShare(outcome: NonNullable<DeliverySample["outcome"]>): number | undefined {
  if (outcome.verdict === "failure") return reworkedShare;
  const hasWeakenedVerifier = outcome.taint?.some(
    (flag) => flag !== "edited-tests",
  );
  return hasWeakenedVerifier ? undefined : 1;
}

export function outcomeStats(
  samples: readonly DeliverySample[],
  task: TaskKind,
): Record<string, OutcomeStats> {
  const stats: Record<string, OutcomeStats> = {};
  for (const sample of samples) {
    if (sample.task !== task || !sample.model) continue;
    const share = acceptedShare(sample);
    if (share === undefined) continue;
    const key = statsKey(providerEngine(sample.engine), sample.model);
    const modelStats = (stats[key] ??= { success: 0, failure: 0 });
    modelStats.success += share;
    modelStats.failure += 1 - share;
    if (sample.costUsd === undefined) continue;
    modelStats.costUsd = (modelStats.costUsd ?? 0) + sample.costUsd;
    modelStats.priced = (modelStats.priced ?? 0) + 1;
  }
  return stats;
}

const tiersFromCheapest: Tier[] = ["fast", "balanced", "strong"];

export function nextTier(
  task: Task,
  outcome: TaskOutcome,
  depth: number,
): Tier | undefined {
  if (!task.task || !task.routeTier || task.routeTier === "strong") return;
  if (task.review || outcome.verdict !== "failure" || depth >= 2) return;
  if (!cheapEvidence(task, outcome)) return;
  return tiersFromCheapest[tiersFromCheapest.indexOf(task.routeTier) + 1];
}

function cheapEvidence(task: Task, outcome: TaskOutcome): boolean {
  return (
    task.state === "failed" ||
    outcome.verifier?.passed === false ||
    (task.state === "completed" && !checkOutput(task.result).ok)
  );
}
