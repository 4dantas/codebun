import type { Finding } from "../review-findings";
import {
  providerEngine,
  type ChangeSet,
  type Task,
  type TaskOutcome,
  type VerificationCheck,
} from "../types";
import { statsKey, type OutcomeStats, type TaskKind, type Tier } from "./types";

export interface ToolRecord {
  id: string;
  kind?: string;
  state?: string;
  target?: string;
  detail?: string;
}

const refusals = [
  /^\s*i (can(?:no|')t|cannot|am unable to|won't) (help|assist)\b/i,
  /^\s*i'm (sorry|unable)\b.{0,40}\b(can't|cannot|unable)\b/i,
  /^\s*(desculpe|sinto muito)?,?\s*(eu )?(não posso|não consigo) (te )?(ajudar|ajudá-lo|ajudar com isso)/i,
];

export function checkOutput(
  text?: string,
): { ok: true } | { ok: false; reason: string } {
  if (!text || !text.trim()) return { ok: false, reason: "empty answer" };
  if (text.length < 400 && refusals.some((rule) => rule.test(text)))
    return { ok: false, reason: "refusal" };
  if (repeatedLine(text))
    return { ok: false, reason: "degenerate answer (repeated line)" };
  if ((text.match(/^\s*```/gm)?.length ?? 0) % 2)
    return { ok: false, reason: "unbalanced code fence" };
  return { ok: true };
}

function repeatedLine(text: string): boolean {
  let previousLine = "";
  let repeatedCount = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length < 4) continue;
    repeatedCount = line === previousLine ? repeatedCount + 1 : 1;
    previousLine = line;
    if (repeatedCount >= 5) return true;
  }
  return false;
}

const verifierCommand =
  /(?:bun test|(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|typecheck|check|build)|npx tsc|bunx tsc|tsc|eslint|biome|vitest|jest|pytest|cargo (?:test|check|build|clippy)|go (?:test|vet|build)|make (?:test|check|lint))\b/g;
const commandStart =
  /(?:^|[;&|]|-l?c\s+['"]|\b(?:timeout(?:\s+-\S+)*\s+\S+|time|rtk|exec|env|flock(?:\s+-\S+)*(?:\s+\d+)?\s+\S+|-p\s+\S+|-q|--scope|--user))\s*(?:[A-Za-z_]\w*=\S*\s+)*$/;
const canHideExitCode = (rest: string) =>
  /[;|\n]|…|(?<![&><\\])&(?![&>])/.test(rest);
const isVerifier = (command = "") =>
  [...command.matchAll(verifierCommand)].some(
    (match) =>
      commandStart.test(command.slice(0, match.index)) &&
      !canHideExitCode(command.slice(match.index! + match[0].length)),
  );
const isFinishedState = (state?: string) =>
  state === "completed" || state === "failed";

export function checkKind(command: string): VerificationCheck["kind"] {
  const matched =
    [...command.matchAll(verifierCommand)].find((match) =>
      commandStart.test(command.slice(0, match.index)),
    )?.[0] ?? "";
  if (/test|jest/.test(matched)) return "test";
  if (/tsc|typecheck|check$/.test(matched)) return "typecheck";
  if (/lint|clippy|biome|vet/.test(matched)) return "lint";
  if (/build/.test(matched)) return "build";
  return "custom";
}

export function verificationChecks(tools: ToolRecord[]): VerificationCheck[] {
  const firstToolIndex = new Map<string, number>();
  const latestToolRecords = new Map<string, ToolRecord>();
  let lastEditIndex = -1;
  tools.forEach((tool, index) => {
    if (!firstToolIndex.has(tool.id)) firstToolIndex.set(tool.id, index);
    const merged = { ...latestToolRecords.get(tool.id), ...tool };
    latestToolRecords.set(tool.id, merged);
    if (merged.kind === "edit" || merged.kind === "write")
      lastEditIndex = index;
  });
  const runs = [...latestToolRecords.values()]
    .filter(
      (tool) =>
        tool.kind === "run" &&
        isFinishedState(tool.state) &&
        firstToolIndex.get(tool.id)! > lastEditIndex &&
        isVerifier(tool.target),
    )
    .sort((a, b) => firstToolIndex.get(a.id)! - firstToolIndex.get(b.id)!);
  const checks = new Map<string, VerificationCheck>();
  for (const tool of runs) {
    const command = tool.target!.trim();
    checks.delete(command);
    checks.set(command, {
      command,
      kind: checkKind(command),
      passed: tool.state === "completed",
      origin: "agent",
    });
  }
  return [...checks.values()];
}

function decidingCheck(checks: VerificationCheck[]) {
  const selected =
    checks.findLast((check) => check.passed !== true) ?? checks.at(-1);
  if (selected)
    return { command: selected.command, passed: selected.passed === true };
}

export function verification(tools: ToolRecord[]) {
  return decidingCheck(verificationChecks(tools));
}

const testFile = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\./;
const configFile =
  /(^|\/)(tsconfig[^/]*\.json|\.?eslint(rc|\.config)[^/]*|biome\.jsonc?|\.?prettier(rc|\.config)[^/]*|(vitest|jest)\.config\.[^/]+|bunfig\.toml)$|(^|\/)\.github\/workflows\//;
const scriptLine = /"(test|lint|typecheck|check|build)"/;
const skipping = /\.skip\(|\.only\(|test\.todo|\bxit\(|\bxdescribe\(/;

export function weakenedChecks(patch?: string): string[] {
  if (!patch) return [];
  const found = new Set<string>();
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/^b\//, "");
      if (name !== "/dev/null") file = name;
      continue;
    } else if (line.startsWith("--- ")) {
      const old = line.slice(4).replace(/^a\//, "");
      if (old !== "/dev/null") file = old;
    } else if (line.startsWith("diff --git ")) {
      file = line.split(" b/")[1] ?? "";
    }
    if (configFile.test(file)) found.add("edited-verifier-config");
    const changed = line[0] === "+" || line[0] === "-";
    if (!changed || line.startsWith("+++") || line.startsWith("---")) continue;
    if (/(^|\/)package\.json$/.test(file) && scriptLine.test(line))
      found.add("edited-verifier-config");
    if (!testFile.test(file)) continue;
    if (line[0] === "-" && line.slice(1).trim()) found.add("edited-tests");
    if (line[0] === "+" && skipping.test(line)) found.add("skipped-tests");
  }
  return [...found];
}

function keptAgentChecks(outcome?: TaskOutcome): VerificationCheck[] {
  if (outcome?.checks)
    return outcome.checks.filter((check) => check.origin === "agent");
  const verifier = outcome?.verifier;
  if (!verifier || !isVerifier(verifier.command)) return [];
  return [{ ...verifier, kind: checkKind(verifier.command), origin: "agent" }];
}

const replacedReason = "replaced by a retry/escalation";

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

export function classifyOutcome(input: OutcomeEvidence): TaskOutcome {
  const { task, now } = input;
  const evidence = task.editing ? recordedEvidence(input) : undefined;
  const recordedChecks = {
    ...(evidence?.revision && { revision: evidence.revision }),
    ...(evidence?.checks.length && { checks: evidence.checks }),
  };
  const conclude = (
    verdict: TaskOutcome["verdict"],
    reason: string,
    extra: Partial<TaskOutcome> = {},
  ): TaskOutcome => ({
    verdict,
    reason,
    ...recordedChecks,
    ...extra,
    evaluatedAt: now,
  });
  if (task.infrastructureFailure)
    return conclude("unverified", "executor unavailable");
  if (task.escalatedTo || input.retried)
    return conclude("failure", replacedReason);
  if (task.state === "failed" || task.state === "unknown")
    return conclude("failure", `task ${task.state}`);
  if (task.state === "cancelled") {
    if (task.error && task.dispatched) return conclude("failure", "timed out");
    return conclude(
      "unverified",
      task.error ? "never started" : "stopped by the user",
    );
  }
  const output = checkOutput(task.result);
  if (!output.ok) return conclude("failure", output.reason);
  if (evidence) return editOutcome(input, evidence, conclude);
  if (task.review) return reviewOutcome(task.review, conclude);
  return conclude("unverified", "no verification evidence");
}

type ConcludeOutcome = (
  verdict: TaskOutcome["verdict"],
  reason: string,
  extra?: Partial<TaskOutcome>,
) => TaskOutcome;

function editOutcome(
  { findings, task }: OutcomeEvidence,
  evidence: EditEvidence,
  conclude: ConcludeOutcome,
): TaskOutcome {
  const { verifier } = evidence;
  if (task.changeSet?.didWorktreeFinishFail)
    return conclude("failure", "project verification failed", evidence);
  const unresolved =
    findings?.filter(
      (finding) => finding.state === "open" || finding.state === "fixing",
    ) ?? [];
  const serious = unresolved.filter(
    (finding) => finding.severity === "bug" || finding.severity === "security",
  );
  if (serious.length)
    return conclude(
      "failure",
      `review found ${serious.length} bug/security findings`,
      evidence,
    );
  if (verifier && !verifier.passed)
    return conclude(
      "failure",
      `verifier failed: ${verifier.command}`,
      evidence,
    );
  const flags = weakenedChecks(task.changeSet?.patch);
  if (verifier) {
    return flags.length
      ? conclude("tainted", `verifier passed but ${flags.join(", ")}`, {
          ...evidence,
          taint: flags,
        })
      : conclude("success", `verifier passed: ${verifier.command}`, evidence);
  }
  const editEvidence = flags.length ? { ...evidence, taint: flags } : evidence;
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
  if (changeStatus !== "applied") {
    if (outcome.verdict === "success") return 1;
    return outcome.verdict === "failure" ? 0 : undefined;
  }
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
