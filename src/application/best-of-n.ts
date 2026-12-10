import { t } from "../i18n/core";
import { taskMetrics } from "../domain/task-metrics";
import { isEngine, type EngineId, type Task, type Usage } from "../domain/types";

export interface BestOfNChoice {
  engine: EngineId;
  model?: string;
  effort?: string;
}

export interface ParsedBestOfN {
  choices: BestOfNChoice[];
  prompt: string;
}

export function normalizeGroup(group?: string): string | undefined {
  if (group === undefined) return undefined;
  const trimmed = group.trim();
  if (!trimmed || trimmed.length > 120 || /[\0-\x1f\x7f]/.test(trimmed))
    throw new Error(t("core.groupInvalid"));
  return trimmed;
}

export function parseBestOfN(command: string): ParsedBestOfN {
  const commandBody = command.trim().replace(/^\/best-of-n(?=\s|$)\s*/i, "");
  const firstWhitespace = /\s/.exec(commandBody);
  if (!firstWhitespace) throw new Error(t("cmd.bestOfNUsage"));
  const choicesText = commandBody.slice(0, firstWhitespace.index).trim();
  const prompt = commandBody.slice(firstWhitespace.index).trim();
  if (!choicesText || !prompt) throw new Error(t("cmd.bestOfNUsage"));
  const choiceSpecs = choicesText.split(",");
  if (choiceSpecs.length < 2) throw new Error(t("cmd.bestOfNUsage"));
  const choices: BestOfNChoice[] = [];
  for (const specification of choiceSpecs) {
    const trimmed = specification.trim();
    if (!trimmed) throw new Error(t("cmd.bestOfNUsage"));
    const colon = trimmed.indexOf(":");
    const engine = (colon < 0 ? trimmed : trimmed.slice(0, colon)).trim();
    const model = colon < 0 ? undefined : trimmed.slice(colon + 1).trim();
    if (!isEngine(engine)) throw new Error(t("cmd.chooseEngine"));
    if (colon >= 0 && !model) throw new Error(t("cmd.bestOfNUsage"));
    choices.push(model ? { engine, model } : { engine });
  }
  return { choices, prompt };
}

export function patchStats(patch?: string): {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
} {
  if (!patch || !patch.trim())
    return { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let isInHunk = false;
  let hasFileHeader = false;
  const lines = patch.replace(/\r?\n$/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (
      /^diff --git a\/.+ b\/.+$/.test(line) ||
      /^diff --(?:cc|combined) .+$/.test(line)
    ) {
      filesChanged++;
      hasFileHeader = true;
      isInHunk = false;
      continue;
    }
    if (line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) {
      if (!hasFileHeader) filesChanged++;
      hasFileHeader = false;
      isInHunk = false;
      continue;
    }
    if (/^@@+ -\d+/.test(line)) {
      if (filesChanged === 0) filesChanged = 1;
      isInHunk = true;
      continue;
    }
    if (!isInHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++ ")) linesAdded++;
    else if (line.startsWith("-") && !line.startsWith("--- ")) linesRemoved++;
  }
  return { filesChanged, linesAdded, linesRemoved };
}

const testLinePattern =
  /\b(bun\s+test|npm\s+test|pnpm\s+test|yarn\s+test|pytest|cargo\s+test|go\s+test|vitest|jest|\d+\s+pass(?:ed|aram|ou)?|\d+\s+fail(?:ed|haram|hou)?|test(?:e|es|s)?\b)/i;

export function extractTestReport(result?: string): string | undefined {
  const clean = result?.trim();
  if (!clean) return undefined;
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*+#>\s]+/, "").trim())
    .filter(Boolean);
  if (!lines.length) return undefined;
  const matched = lines.filter((line) => testLinePattern.test(line));
  const picked = matched.length ? matched.slice(0, 2).join(" · ") : lines.at(-1)!;
  return picked.length > 160 ? `${picked.slice(0, 159)}…` : picked;
}

export interface ComparisonParticipant {
  task: Task;
  engine: EngineId;
  model?: string;
  effort?: string;
  state: Task["state"];
  status: "pending" | "applied" | "conflict" | "discarded" | "unknown";
  durationMs?: number;
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  testReport?: string;
  canChoose: boolean;
}

export interface ComparisonGroup {
  group: string;
  prompt: string;
  createdAt: string;
  winnerId?: string;
  participants: ComparisonParticipant[];
}

export function groupComparisons(
  tasks: readonly Task[],
  usage: Readonly<Record<string, Usage>> | ReadonlyMap<string, Usage> = {},
): ComparisonGroup[] {
  const getUsage = (id: string): Usage | undefined =>
    usage instanceof Map ? usage.get(id) : (usage as Readonly<Record<string, Usage>>)[id];
  const byGroup = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.group) continue;
    const groupedTasks = byGroup.get(task.group) ?? [];
    groupedTasks.push(task);
    byGroup.set(task.group, groupedTasks);
  }
  const groups: ComparisonGroup[] = [];
  for (const [group, groupedTasks] of byGroup) {
    const items = [...groupedTasks].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
    const winner = items.find((task) => task.changeSet?.status === "applied");
    const participants = items.map((task) => describeParticipant(task, getUsage(task.id), !!winner));
    groups.push({
      group,
      prompt: items[0]?.prompt ?? "",
      createdAt: items[0]?.createdAt ?? "",
      winnerId: winner?.id,
      participants,
    });
  }
  return groups.reverse();
}

function describeParticipant(task: Task, usage: Usage | undefined, hasWinner: boolean): ComparisonParticipant {
  const metrics = taskMetrics(task, usage);
  const changeSet = task.changeSet;
  const stats =
    changeSet?.filesChanged !== undefined
      ? {
          filesChanged: changeSet.filesChanged,
          linesAdded: changeSet.linesAdded ?? 0,
          linesRemoved: changeSet.linesRemoved ?? 0,
        }
      : patchStats(changeSet?.patch);
  const status: ComparisonParticipant["status"] = task.discarded
    ? "discarded"
    : (changeSet?.status ?? "pending");
  const canChoose =
    !hasWinner &&
    !task.discarded &&
    changeSet?.status === "pending" &&
    (!!changeSet.resultCommit || task.state === "completed");
  return {
    task,
    engine: task.engine,
    model: task.model,
    effort: task.effort,
    state: task.state,
    status,
    durationMs: metrics.durationMs,
    tokens: metrics.tokens,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    costUsd: metrics.costUsd,
    filesChanged: stats.filesChanged,
    linesAdded: stats.linesAdded,
    linesRemoved: stats.linesRemoved,
    testReport: extractTestReport(task.result),
    canChoose,
  };
}
