import type { Database } from "bun:sqlite";
import type { StoredDelivery, TokenUsage } from "../../domain/models/outcomes";
import type { EngineId, TaskOutcome } from "../../domain/types";

export interface StoredDeliveryRow {
  id: string;
  fields: string;
}

export const storedDeliveryPaths = [
  "task",
  "engine",
  "model",
  "editing",
  "changeSet.status",
  "outcome.verdict",
  "outcome.reason",
  "outcome.taint",
  "outcome.hasDecidedFindings",
]
  .map((path) => `'$.${path}'`)
  .join(",");

export function readStoredDelivery({
  id,
  fields,
}: StoredDeliveryRow): StoredDelivery[] {
  const [
    task,
    engine,
    model,
    editing,
    changeStatus,
    verdict,
    reason,
    taint,
    hasDecidedFindings,
  ] = JSON.parse(fields).map((field: unknown) => field ?? undefined);
  if (typeof verdict !== "string" || typeof engine !== "string") return [];
  return [
    {
      id,
      task,
      engine: engine as EngineId,
      model,
      editing: !!editing,
      changeStatus,
      outcome: {
        verdict: verdict as TaskOutcome["verdict"],
        reason: String(reason ?? ""),
        taint: Array.isArray(taint) ? taint : undefined,
        hasDecidedFindings,
      },
    },
  ];
}

type UsageByModel = Record<string, TokenUsage>;

interface UsageRow {
  id: number;
  taskId: string;
  delta: string;
  models: string | null;
}

const usageFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheCreationTokens",
] as const;
const usageRowsSql = `SELECT id, actor_id AS taskId, json_extract(payload_json,'$.delta') AS delta,
  CASE WHEN json_type(payload_json,'$.models')='object' THEN json_extract(payload_json,'$.models') END AS models
  FROM events WHERE kind='usage' AND json_type(payload_json,'$.delta')='object'`;

function addUsage(
  usageByModel: UsageByModel,
  model: string,
  delta: Partial<TokenUsage> | null,
) {
  if (!usageFields.some((field) => Number(delta?.[field]) > 0)) return;
  const total = (usageByModel[model] ??= {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  });
  for (const field of usageFields) total[field] += Number(delta?.[field]) || 0;
}

export class DeliveryUsage {
  private usageByTask = new Map<string, UsageByModel>();
  private lastEventId = 0;
  constructor(private database: Database) {}

  read(taskIds: string[]): Map<string, UsageByModel> {
    this.addRecentEvents();
    const unread = taskIds.filter((taskId) => !this.usageByTask.has(taskId));
    for (const taskId of unread) this.usageByTask.set(taskId, {});
    if (unread.length)
      this.addRows(
        this.database
          .query<UsageRow, [string, number]>(
            `${usageRowsSql} AND actor_id IN (SELECT value FROM json_each(?)) AND id<=?`,
          )
          .all(JSON.stringify(unread), this.lastEventId),
      );
    return this.usageByTask;
  }

  private addRecentEvents() {
    const newest =
      this.database
        .query<{ id: number | null }, []>("SELECT max(id) AS id FROM events")
        .get()?.id ?? 0;
    if (this.usageByTask.size)
      this.addRows(
        this.database
          .query<UsageRow, [number, number]>(
            `${usageRowsSql} AND id>? AND id<=?`,
          )
          .all(this.lastEventId, newest),
      );
    this.lastEventId = newest;
  }

  private addRows(rows: UsageRow[]) {
    for (const { taskId, delta, models } of rows) {
      const usageByModel = this.usageByTask.get(taskId);
      if (!usageByModel) continue;
      const deltasByModel = Object.entries(JSON.parse(models ?? "{}"));
      if (!deltasByModel.length)
        addUsage(usageByModel, "", JSON.parse(delta));
      for (const [model, modelDelta] of deltasByModel)
        addUsage(usageByModel, model, modelDelta as Partial<TokenUsage> | null);
    }
  }
}
