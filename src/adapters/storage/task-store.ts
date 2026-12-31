import type { UsageSource } from "../../ports/persistence";
import { usageBaseline } from "./usage";
import { trimToolDetail } from "./tool-detail";
import { settledDeliveryCondition } from "./schema";
import { type Task, type EventData, type EventKind, type UsageRecord } from "../../domain/types";
import { agentName, normalizeAgentName } from "../../domain/agent-identity";
import { type StoredDelivery } from "../../domain/models/outcomes";
import { DeliveryUsage, readStoredDelivery, storedDeliveryPaths, type StoredDeliveryRow } from "./stored-delivery";
import { MessageStore } from "./message-store";

const RECENT_DELIVERY_LIMIT = 600;

export class TaskRowStore extends MessageStore {
  usageBaseline(conversationId: string, actorId: string, source: UsageSource) {
    return usageBaseline(this.db, conversationId, actorId, source);
  }
  saveTask(task: Task) {
    const serializedTask = JSON.stringify({ ...task, name: normalizeAgentName(task.name) ?? agentName(task) });
    this.db
      .query("INSERT OR REPLACE INTO tasks VALUES(?,?,?)")
      .run(task.id, task.conversationId, serializedTask);
    return JSON.parse(serializedTask) as Task;
  }
  tasksInWorktree(path: string) {
    return this.db.query<{ task_json: string }, [string]>(
      "SELECT task_json FROM tasks WHERE json_extract(task_json, '$.changeSet.worktree') = ?",
    ).all(path).flatMap(({ task_json: serializedTask }) => {
      try { return [JSON.parse(serializedTask) as Task]; }
      catch { return []; }
    });
  }
  worktreeTasks(ids: string[]) {
    return this.db.query<{
      id: string;
      path: string;
      repository: string;
      state: Task["state"];
      completedAt: string | null;
      updatedAt: string;
      unreviewed: number;
    }, [string]>(`
      SELECT json_extract(task_json,'$.changeSet.id') AS id,
             json_extract(task_json,'$.changeSet.worktree') AS path,
             json_extract(task_json,'$.changeSet.repository') AS repository,
             json_extract(task_json,'$.state') AS state,
             json_extract(task_json,'$.completedAt') AS completedAt,
             json_extract(task_json,'$.updatedAt') AS updatedAt,
             json_extract(task_json,'$.changeSet.status') IS NOT 'applied'
               AND json_extract(task_json,'$.changeSet.status') IS NOT 'discarded'
               AND json_extract(task_json,'$.changeSet.patch') IS NOT '' AS unreviewed
      FROM tasks
      WHERE json_extract(task_json,'$.changeSet.id') IN (SELECT value FROM json_each(?))
        AND json_extract(task_json,'$.changeSet.worktree') IS NOT NULL
    `).all(JSON.stringify(ids));
  }
  private deliveryUsage?: DeliveryUsage;
  settledDeliveries(): StoredDelivery[] {
    const rows = this.db.query<StoredDeliveryRow, [number]>(`
      SELECT id, json_extract(task_json,${storedDeliveryPaths}) AS fields
      FROM tasks WHERE rowid IN (
        SELECT rowid FROM tasks INDEXED BY tasks_settled_deliveries
        WHERE ${settledDeliveryCondition} ORDER BY rowid DESC LIMIT ?)
    `).all(RECENT_DELIVERY_LIMIT);
    const deliveries = rows.flatMap(readStoredDelivery);
    this.deliveryUsage ??= new DeliveryUsage(this.db);
    const usageByTask = this.deliveryUsage.read(deliveries.map(({ id }) => id));
    return deliveries.map((delivery) => ({ ...delivery, usageByModel: usageByTask.get(delivery.id) }));
  }
  latestUsageRecords(conversationId: string): { actorId: string; record: UsageRecord }[] {
    return this.db
      .query<{ actorId: string; payload_json: string }, [string]>(
        `SELECT actor_id AS actorId, payload_json FROM events WHERE id IN (
           SELECT max(id) FROM events
           WHERE conversation_id=? AND kind='usage' AND json_extract(payload_json,'$.version') IS NOT NULL
           GROUP BY actor_id
         ) ORDER BY id`,
      )
      .all(conversationId)
      .map(({ actorId, payload_json: serialized }) => ({ actorId, record: JSON.parse(serialized) }));
  }
  toolEvents(conversationId: string, actorId: string): EventData["tool"][] {
    return (
      this.db
        .query("SELECT json_remove(payload_json,'$.detail') AS payload_json FROM events WHERE conversation_id=? AND kind='tool' AND actor_id=? ORDER BY id")
        .all(conversationId, actorId) as { payload_json: string }[]
    ).map(({ payload_json: serialized }) => JSON.parse(serialized));
  }
  tasks(conversationId: string): Task[] {
    return (
      this.db
        .query("SELECT task_json FROM tasks WHERE conversation_id=? ORDER BY rowid")
        .all(conversationId) as { task_json: string }[]
    ).map(({ task_json: serializedTask }) => {
      const task: Task = JSON.parse(serializedTask);
      return { ...task, name: normalizeAgentName(task.name) ?? agentName(task) };
    });
  }
  inspectTasks(conversationId: string, summary = false, taskId?: string) {
    const taskProjection = summary
      ? `json_remove(task_json, '$.prompt', '$.result', '$.outcome', '$.changeSet.patch',
          '$.changeSet.setupLog', '$.changeSet.worktreeFinishLog', '$.changeSet.finishLog',
          '$.review.findings', '$.error')`
      : "task_json";
    const summaryColumns = summary
      ? `, (SELECT count(*) FROM json_each(task_json,'$.review.findings')
             WHERE json_extract(value,'$.state')='open') AS open,
            substr(json_extract(task_json,'$.error'),1,400) AS error`
      : "";
    const rows = this.db.query<{ task_json: string; open?: number; error?: string }, [string, ...string[]]>(
      `SELECT ${taskProjection} AS task_json${summaryColumns} FROM tasks WHERE conversation_id=? ${taskId ? "AND id=?" : ""} ORDER BY rowid`,
    ).all(conversationId, ...(taskId ? [taskId] : []));
    return rows.map(({ task_json: serializedTask, open, error }) => ({
      task: { ...JSON.parse(serializedTask) as Task, ...(error ? { error } : {}) },
      open,
    }));
  }
  event<K extends EventKind>(conversationId: string, actorId: string, kind: K, eventData: EventData[K]) {
    const toolEvent = kind === "tool" ? eventData as EventData["tool"] : undefined;
    const detail = toolEvent && trimToolDetail(toolEvent.detail);
    this.db
      .query(
        "INSERT INTO events(conversation_id,actor_id,kind,payload_json,recorded_at) VALUES(?,?,?,?,?)",
      )
      .run(conversationId, actorId, kind, JSON.stringify(toolEvent && detail !== toolEvent.detail ? { ...toolEvent, detail } : eventData), new Date().toISOString());
  }
}
