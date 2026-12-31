import { t } from "../i18n/core";

export const severities = ["bug", "warning", "security"] as const;
export type Severity = (typeof severities)[number];
export const findingStates = ["open", "fixing", "fixed", "invalid"] as const;
export type FindingState = (typeof findingStates)[number];
export interface Finding {
  id: string;
  severity: Severity;
  file: string;
  line?: number;
  title: string;
  explanation: string;
  state: FindingState;
}
export interface Review {
  baseline?: string;
  isConclusive?: boolean;
  deliveryRevision?: string;
  revision?: string;
  delta?: string;
  previousReview?: string;
  reviewTarget: string;
  findings: Finding[];
  carriedFindingIds?: string[];
}

const maxFindings = 100;

const boundedText = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;
const escapesRepository = (path: string) =>
  /^([\\/]|[a-z]:)/i.test(path) || path.split(/[\\/]/).includes("..");
const repositoryRelativePath = (value: unknown) =>
  typeof value === "string" &&
  value.length <= 500 &&
  !/[\u0000-\u001f]/.test(value) &&
  !escapesRepository(value)
    ? value.replace(/^(\.\/)+/, "")
    : undefined;

function extractJson(reply: string): unknown {
  const fenced = reply.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  for (const candidate of [fenced?.[1], reply, reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)]) {
    if (!candidate?.trim()) continue;
    try {
      return JSON.parse(candidate);
    } catch {
    }
  }
}

type ParsedFinding = Omit<Finding, "state" | "id"> & { id?: string };

export function parseFindings(reply: string): ParsedFinding[] | undefined {
  const replyJson = extractJson(reply);
  const candidates = Array.isArray(replyJson) ? replyJson : (replyJson as { findings?: unknown } | undefined)?.findings;
  if (!Array.isArray(candidates) || candidates.length > maxFindings) return;
  const findings: ParsedFinding[] = [];
  for (const candidate of candidates) {
    const finding = parseFinding(candidate);
    if (!finding) return;
    findings.push(finding);
  }
  return findings;
}

function parseFinding(candidate: unknown): ParsedFinding | undefined {
  if (!candidate || typeof candidate !== "object") return;
  const reportedFinding = candidate as Record<string, unknown>;
  const severity = severities.find((name) => name === reportedFinding.severity);
  const title = boundedText(reportedFinding.title, 300);
  const explanation = boundedText(reportedFinding.explanation, 8000);
  const file = reportedFinding.file == null || reportedFinding.file === "" ? "" : repositoryRelativePath(reportedFinding.file);
  const line = reportedFinding.line;
  if (!severity || !title || !explanation || file === undefined) return;
  if (line !== undefined && line !== null && !(Number.isInteger(line) && (line as number) > 0)) return;
  return {
    ...(typeof reportedFinding.id === "string" ? { id: reportedFinding.id } : {}),
    severity,
    file,
    ...(typeof line === "number" ? { line } : {}),
    title,
    explanation,
  };
}

const findingIdentity = (finding: Pick<Finding, "file" | "title">) =>
  `${finding.file}\n${finding.title.toLowerCase().replace(/\s+/g, " ")}`;

export function mergeFindings(previous: Finding[], reply: string, createFindingId: () => string): Finding[] {
  const reportedFindings = parseFindings(reply);
  if (!reportedFindings)
    return [
      ...previous,
      {
        id: createFindingId(),
        severity: "warning",
        file: "",
        title: t("review.unstructured"),
        explanation: reply.trim().slice(0, 8000) || t("review.empty"),
        state: "open",
      },
    ];
  const matchedIds = new Set<string>();
  const currentFindings = reportedFindings.map((reportedFinding): Finding => {
    const earlierFinding = previous.find(
      (finding) => !matchedIds.has(finding.id) && (finding.id === reportedFinding.id || findingIdentity(finding) === findingIdentity(reportedFinding)),
    );
    if (earlierFinding) matchedIds.add(earlierFinding.id);
    const { id: _reportedId, ...findingDetails } = reportedFinding;
    return {
      ...findingDetails,
      id: earlierFinding?.id ?? createFindingId(),
      state: earlierFinding?.state === "invalid" ? "invalid" : "open",
    };
  });
  const absentFindings = previous
    .filter((finding) => !matchedIds.has(finding.id))
    .map((finding): Finding => ({ ...finding, state: finding.state === "invalid" ? "invalid" : "fixed" }));
  return [...currentFindings, ...absentFindings];
}

export function decideFinding(findings: Finding[], findingId: string, action: "fix" | "invalidate"): Finding[] {
  const finding = findings.find((candidate) => candidate.id === findingId);
  if (!finding) throw new Error(t("review.findingNotFound"));
  if (finding.state === "fixed") throw new Error(t("review.findingClosed"));
  return findings.map((candidate) =>
    candidate.id === findingId ? { ...candidate, state: action === "fix" ? "fixing" : "invalid" } : candidate,
  );
}

export const openFindings = (findings: Finding[]) =>
  findings.filter((finding) => finding.state === "open" || finding.state === "fixing");
