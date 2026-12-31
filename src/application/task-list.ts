import { agentName } from "../domain/agent-identity";
import { ChangedKeys } from "../domain/changed-keys";
import type { CoordinatorStore } from "../ports/persistence";
import { terminalStates, type EventData, type Task } from "../domain/types";

function forgetRecovery(task: Task) {
  if (!terminalStates.includes(task.state) || task.state === "unknown" || !task.recoveryId) return;
  delete task.recoveryId;
  delete task.recoveryTarget;
  delete task.recoveryDigest;
}

function hasHistoryChanged(task: Task) {
  const lastEvent = task.history?.at(-1);
  if (!lastEvent || lastEvent.state !== task.state || lastEvent.target !== task.executionTarget) return true;
  return lastEvent.bytes !== task.transferBytes || lastEvent.reason !== task.placementReason;
}

function recordStateHistory(task: Task, at: string) {
  if (!hasHistoryChanged(task)) return;
  (task.history ??= []).push({
    state: task.state, at, target: task.executionTarget,
    reason: task.placementReason, bytes: task.transferBytes,
  });
}

export class TaskList {
  changes = new ChangedKeys();
  private readonly tasks = new Map<string, Task>();
  private readonly running = new Map<string, Task>();
  private readonly metricSignatures = new Map<string, string>();
  private ordered?: Task[];

  constructor(
    tasks: Task[],
    private recoveredTaskIds: readonly string[] = [],
  ) {
    for (const task of tasks) this.index(task);
    this.ordered = tasks;
  }

  get active(): ReadonlyMap<string, Task> {
    return this.running;
  }

  get(id: string) {
    return this.tasks.get(id);
  }

  all() {
    return (this.ordered ??= [...this.tasks.values()]);
  }

  save(task: Task, store: CoordinatorStore) {
    task.updatedAt = new Date().toISOString();
    if (task.state === "starting") task.startedAt ??= task.updatedAt;
    if (terminalStates.includes(task.state))
      task.completedAt ??= task.updatedAt;
    forgetRecovery(task);
    recordStateHistory(task, task.updatedAt);
    const savedTask = store.saveTask(task);
    const metric = taskMetric(task);
    const signature = JSON.stringify(metric);
    if (this.metricSignatures.get(task.id) !== signature) {
      this.metricSignatures.set(task.id, signature);
      store.event(task.conversationId, task.id, "task", metric);
    }
    if (this.recoveredTaskIds.length) {
      for (const id of this.recoveredTaskIds) {
        const recovered = this.tasks.get(id)!;
        this.tasks.delete(id);
        this.tasks.set(id, recovered);
      }
      this.recoveredTaskIds = [];
      this.changes = new ChangedKeys();
    }
    this.tasks.delete(task.id);
    this.index(savedTask);
    this.ordered = undefined;
    this.changes.mark(task.id);
  }

  private index(task: Task) {
    this.tasks.set(task.id, task);
    if (terminalStates.includes(task.state)) this.running.delete(task.id);
    else this.running.set(task.id, task);
  }
}

function taskMetric(task: Task): EventData["task"] {
  const {
    engine,
    model,
    effort,
    rootId,
    parentId,
    state,
    editing,
    depth,
    nativeId,
    startedAt,
    completedAt,
    routeReason,
    routeTier,
    retryOf,
    escalatedFrom,
  } = task;
  return {
    version: 2,
    name: task.name ?? agentName(task),
    engine,
    model,
    effort,
    rootId,
    parentId,
    state,
    editing,
    depth,
    nativeId,
    startedAt,
    completedAt,
    task: task.task,
    tier: task.tier,
    routeReason,
    routeTier,
    retryOf,
    escalatedFrom,
    outcome: task.outcome?.verdict,
  };
}
