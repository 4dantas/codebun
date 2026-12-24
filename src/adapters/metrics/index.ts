import type { Database } from "bun:sqlite";
import type { Conversation, Task } from "../../domain/types";
import type { RtkSavings } from "../../domain/rtk";
import { aggregateMetrics } from "./aggregate";
import { isInRange } from "./scope";
import type { MetricsEvent } from "./types";
import type { MetricsFilter } from "../../domain/metrics";

export { aggregateMetrics } from "./aggregate";
export * from "./types";
export { taskMetrics } from "../../domain/task-metrics";

export function readMetrics(db: Database, filter: MetricsFilter = {}): ReturnType<typeof aggregateMetrics> {
  const conversations = (
    db.query("SELECT conversation_json FROM conversations").all() as { conversation_json: string }[]
  ).map((row) => JSON.parse(row.conversation_json) as Conversation);
  const tasks = (
    db.query("SELECT task_json FROM tasks").all() as { task_json: string }[]
  ).map((row) => JSON.parse(row.task_json) as Task);
  const events = (
    db
      .query(
        `SELECT id,conversation_id AS conversationId,actor_id AS actorId,kind,
          CASE WHEN kind='tool' THEN json_object('id',json_extract(payload_json,'$.id'),'kind',json_extract(payload_json,'$.kind'),'state',json_extract(payload_json,'$.state'),'engine',json_extract(payload_json,'$.engine'),'projectId',json_extract(payload_json,'$.projectId')) ELSE payload_json END AS data,recorded_at AS at
          FROM events WHERE kind IN ('usage','session','subagent','tool','permission','call','dictation','error','performance')`,
      )
      .all() as (Omit<MetricsEvent, "data"> & { data: string })[]
  ).map((row) => ({ ...row, data: JSON.parse(row.data) }) as MetricsEvent);
  return aggregateMetrics({ conversations, tasks, events }, filter);
}

export function aggregateRtkSavings(
  savings: RtkSavings,
  filter: Pick<MetricsFilter, "since" | "until"> = {},
) {
  const daily = (savings.daily ?? []).filter((day) =>
    isInRange(day.day, filter),
  );
  const totals = daily.reduce(
    (total, day) => ({
      commands: total.commands + day.commands,
      inputTokens: total.inputTokens + day.inputTokens,
      outputTokens: total.outputTokens + day.outputTokens,
      tokens: total.tokens + day.tokens,
      filteredInputTokens: total.filteredInputTokens + (day.filteredInputTokens ?? 0),
      filteredSavedTokens: total.filteredSavedTokens + (day.filteredSavedTokens ?? 0),
    }),
    {
      commands: 0,
      inputTokens: 0,
      outputTokens: 0,
      tokens: 0,
      filteredInputTokens: 0,
      filteredSavedTokens: 0,
    },
  );
  return {
    ...totals,
    percent: totals.inputTokens
      ? (totals.tokens / totals.inputTokens) * 100
      : 0,
    filteredPercent: totals.filteredInputTokens
      ? (totals.filteredSavedTokens / totals.filteredInputTokens) * 100
      : undefined,
    daily,
    approximate: !savings.daily?.length,
  };
}
