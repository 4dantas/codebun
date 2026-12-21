import type { Locale } from "../../i18n";
import { readingSizes, type Reading, type ReadingSize, type Report } from "../../domain/insights";
import { textIn } from "../../i18n/core";

export const readingInstructions =
  "You are CodeBun's session analyst. Do not use any tools, do not edit or run anything. Answer only with the JSON object asked for, with no text around it.";

export function readingPrompt(report: Report, language: Locale) {
  const reportDigest = {
    title: report.title,
    request: report.request,
    durationMs: report.numbers.durationMs,
    turns: report.numbers.turns,
    orchestration: report.numbers.orchestration,
    delegates: report.numbers.delegates.map(
      ({ name, engine, state, outcome }) => ({ name, engine, state, outcome }),
    ),
    phases: report.timeline.reduce<Record<string, number>>(
      (sum, { phase, durationMs }) => ({
        ...sum,
        [phase]: (sum[phase] ?? 0) + durationMs,
      }),
      {},
    ),
    problems: report.problems.map(
      ({ id, kind, subject, count, durationMs }) => ({
        id,
        kind,
        subject,
        count,
        durationMs,
      }),
    ),
  };
  return [
    `Analyse this finished coding session from the data below and answer in ${textIn(language, "insights.reading.language")}.`,
    'Answer with one JSON object: {"kind": string (type of task, up to 5 words), "size": "XS"|"S"|"M"|"L"|"XL", "impacts": [{"problem": <id from problems>, "impact": string (one sentence: what it cost or risked)}], "rewrite": string (the original request rewritten as a clear brief, with the changes made and why they were needed)}.',
    "Include one impact for each problem listed, and none for ids that are not listed.",
    "",
    JSON.stringify(reportDigest),
  ].join("\n");
}

const truncatedText = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

export function parseReading(
  text: string,
  report: Report,
): Reading | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return;
  let answer: any;
  try {
    answer = JSON.parse(text.slice(start, end + 1));
  } catch {
    return;
  }
  const size =
    typeof answer?.size === "string"
      ? (answer.size.toUpperCase() as ReadingSize)
      : undefined;
  const kind = truncatedText(answer?.kind, 60);
  const rewrite = truncatedText(answer?.rewrite, 4000);
  if (
    !size ||
    !readingSizes.includes(size) ||
    !kind ||
    !rewrite ||
    !Array.isArray(answer.impacts)
  )
    return;
  const known = new Set(report.problems.map((problem) => problem.id));
  const impacts = answer.impacts
    .map((claimed: any) => ({
      problem: truncatedText(claimed?.problem, 20),
      impact: truncatedText(claimed?.impact, 400),
    }))
    .filter(
      (claimed: { problem: string; impact: string }) =>
        known.has(claimed.problem) && claimed.impact,
    );
  return { kind, size, impacts, rewrite };
}
