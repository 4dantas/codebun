import type { RtkDay, RtkSavings } from "../../domain/rtk";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { execWithDeadline } from "./exec";

const maxInputTokensWithinAgentOutputCap = 7500;

export function filteredByDay(path: string, cwd?: string) {
  try {
    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .query(
          `SELECT substr(timestamp,1,10) AS day, sum(input_tokens) AS input, sum(saved_tokens) AS saved
           FROM commands WHERE input_tokens <= ${maxInputTokensWithinAgentOutputCap}
             AND rtk_cmd NOT LIKE 'rtk read%' AND rtk_cmd NOT LIKE 'rtk bypass%'
             AND rtk_cmd NOT LIKE 'rtk proxy%' AND rtk_cmd NOT LIKE 'rtk:passthrough%'
             AND rtk_cmd NOT LIKE 'rtk fallback%'
             AND (?1 IS NULL OR project_path = ?1 OR substr(project_path, 1, length(?1) + 1) = ?1 || '/')
           GROUP BY day`,
        )
        .all(cwd ?? null) as { day: string; input: number; saved: number }[];
      return new Map(rows.map((row) => [row.day, row]));
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

function reportedDays(
  daily: unknown,
  filtered: ReturnType<typeof filteredByDay>,
): RtkDay[] {
  if (!Array.isArray(daily)) return [];
  return daily
    .filter((day: any) => /^\d{4}-\d{2}-\d{2}$/.test(day.date))
    .map((day: any) => ({
      day: day.date,
      commands: Number(day.commands) || 0,
      inputTokens: Number(day.input_tokens) || 0,
      outputTokens: Number(day.output_tokens) || 0,
      tokens: Number(day.saved_tokens) || 0,
      percent: Number(day.savings_pct) || 0,
      ...(filtered && {
        filteredInputTokens: filtered.get(day.date)?.input ?? 0,
        filteredSavedTokens: filtered.get(day.date)?.saved ?? 0,
      }),
    }));
}

function historyPath(home?: string) {
  if (home) return join(home, ".local/share/rtk/history.db");
  const data =
    process.platform === "darwin"
      ? join(homedir(), "Library/Application Support")
      : process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
  return join(data, "rtk/history.db");
}

export async function readRtkSavings(
  executable: string,
  { home, cwd, withHistory = false }: { home?: string; cwd?: string; withHistory?: boolean },
): Promise<RtkSavings | undefined> {
  try {
    const filtered = withHistory
      ? filteredByDay(historyPath(home), cwd)
      : undefined;
    const historyArgs = withHistory
      ? ["--all", ...(cwd ? ["-p"] : []), "--daily"]
      : [];
    const result = await execWithDeadline(
      [executable, "gain", ...historyArgs, "--format", "json"],
      undefined,
      cwd,
    );
    if (result.code !== 0) return undefined;
    const { summary, daily } = JSON.parse(result.text);
    if (!Number.isFinite(summary?.total_saved) || summary.total_saved < 0)
      return undefined;
    return {
      tokens: Number(summary.total_saved),
      percent: Math.round(Number(summary.avg_savings_pct) || 0),
      ...(withHistory ? { daily: reportedDays(daily, filtered) } : {}),
    };
  } catch {
    return undefined;
  }
}
