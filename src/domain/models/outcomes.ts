import type { Finding } from "../review-findings";
import type { Task, TaskOutcome, VerificationCheck } from "../types";
import {
  checkKind,
  checkOutput,
  decidingCheck,
  isVerifier,
  verificationChecks,
  weakenedChecks,
  type ToolRecord,
} from "./outcome-checks";
import { replacedReason } from "./delivery-stats";

export * from "./delivery-stats";
export {
  checkKind,
  checkOutput,
  verification,
  verificationChecks,
  weakenedChecks,
  type ToolRecord,
} from "./outcome-checks";

function keptAgentChecks(outcome?: TaskOutcome): VerificationCheck[] {
  if (outcome?.checks)
    return outcome.checks.filter((check) => check.origin === "agent");
  const verifier = outcome?.verifier;
  if (!verifier || !isVerifier(verifier.command)) return [];
  return [{ ...verifier, kind: checkKind(verifier.command), origin: "agent" }];
}

type OutcomeEvidence = {
  task: Task;
  tools?: ToolRecord[];
  findings?: Finding[];
  retried?: boolean;
  now: string;
};

function recordedEvidence({ tools, task }: OutcomeEvidence) {
  const revision = task.changeSet?.resultCommit;
  const kept = task.outcome?.revision === revision ? task.outcome : undefined;
  const checks = [
    ...(tools?.length ? verificationChecks(tools) : keptAgentChecks(kept)),
    ...(task.remoteChecks ?? []),
    ...(task.changeSet?.finishChecks ?? []),
  ];
  return { revision, checks, verifier: decidingCheck(checks) };
}

type EditEvidence = ReturnType<typeof recordedEvidence>;

function unfinishedVerdict({ task, retried }: OutcomeEvidence): Verdict | undefined {
  if (task.infrastructureFailure)
    return ["unverified", "executor unavailable"];
  if (task.escalatedTo || retried) return ["failure", replacedReason];
  if (task.state === "failed" || task.state === "unknown")
    return ["failure", `task ${task.state}`];
  if (task.state === "cancelled") return cancelledVerdict(task);
  const output = checkOutput(task.result);
  if (!output.ok) return ["failure", output.reason];
}

function cancelledVerdict(task: Task): Verdict {
  if (task.error && task.dispatched) return ["failure", "timed out"];
  return ["unverified", task.error ? "never started" : "stopped by the user"];
}

export function classifyOutcome(input: OutcomeEvidence): TaskOutcome {
  const { task, now } = input;
  const evidence = task.editing ? recordedEvidence(input) : undefined;
  const recordedChecks = {
    ...(evidence?.revision && { revision: evidence.revision }),
    ...(evidence?.checks.length && { checks: evidence.checks }),
  };
  const conclude: ConcludeOutcome = (verdict, reason, extra = {}) => ({
    verdict,
    reason,
    ...recordedChecks,
    ...extra,
    evaluatedAt: now,
  });
  const unfinished = unfinishedVerdict(input);
  if (unfinished) return conclude(...unfinished);
  if (evidence) return editOutcome(input, evidence, conclude);
  if (task.review) return reviewOutcome(task.review, conclude);
  return conclude("unverified", "no verification evidence");
}

type Verdict = [verdict: TaskOutcome["verdict"], reason: string];

type ConcludeOutcome = (
  verdict: TaskOutcome["verdict"],
  reason: string,
  extra?: Partial<TaskOutcome>,
) => TaskOutcome;

function unresolvedFindings(findings?: Finding[]) {
  return (
    findings?.filter(
      (finding) => finding.state === "open" || finding.state === "fixing",
    ) ?? []
  );
}

function failedEvidenceReason(
  task: Task,
  unresolved: Finding[],
  verifier: EditEvidence["verifier"],
): string | undefined {
  if (task.changeSet?.didWorktreeFinishFail) return "project verification failed";
  const serious = unresolved.filter(
    (finding) => finding.severity === "bug" || finding.severity === "security",
  );
  if (serious.length) return `review found ${serious.length} bug/security findings`;
  if (verifier && !verifier.passed) return `verifier failed: ${verifier.command}`;
}

function editOutcome(
  { findings, task }: OutcomeEvidence,
  evidence: EditEvidence,
  conclude: ConcludeOutcome,
): TaskOutcome {
  const { verifier } = evidence;
  const unresolved = unresolvedFindings(findings);
  const failure = failedEvidenceReason(task, unresolved, verifier);
  if (failure) return conclude("failure", failure, evidence);
  const flags = weakenedChecks(task.changeSet?.patch);
  const editEvidence = flags.length ? { ...evidence, taint: flags } : evidence;
  if (verifier)
    return flags.length
      ? conclude("tainted", `verifier passed but ${flags.join(", ")}`, editEvidence)
      : conclude("success", `verifier passed: ${verifier.command}`, editEvidence);
  if (findings && !unresolved.length)
    return conclude("success", "clean review", editEvidence);
  return conclude(
    "unverified",
    "no verifier ran after the last edit",
    editEvidence,
  );
}

function reviewOutcome(
  review: NonNullable<Task["review"]>,
  conclude: ConcludeOutcome,
): TaskOutcome {
  const findings = review.findings.filter(
    (finding) => !review.carriedFindingIds?.includes(finding.id),
  );
  const count = (state: Finding["state"]) =>
    findings.filter((finding) => finding.state === state).length;
  const accepted = count("fixing") + count("fixed");
  const invalid = count("invalid");
  if (!accepted && !invalid)
    return conclude("unverified", "findings not decided yet");
  return accepted >= invalid
    ? conclude(
        "success",
        `${accepted} findings accepted, ${invalid} invalidated`,
        { hasDecidedFindings: true },
      )
    : conclude("failure", "most findings invalidated", {
        hasDecidedFindings: true,
      });
}
