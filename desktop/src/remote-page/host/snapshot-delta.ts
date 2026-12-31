import type { Snapshot, SnapshotDelta } from "../../contracts/protocol";

function sameTask(
  previous: Snapshot["tasks"][number],
  next: Snapshot["tasks"][number],
) {
  return (
    previous.updatedAt === next.updatedAt &&
    JSON.stringify(previous) === JSON.stringify(next)
  );
}

export function mergeSnapshot(
  previous: Snapshot | undefined,
  next: SnapshotDelta,
): Snapshot {
  const { taskUpdates, usageUpdates, ...fields } = next;
  const merged = { ...previous, ...fields } as Snapshot;
  for (const key of Object.keys(fields) as (keyof Snapshot)[])
    if (fields[key] === null) delete merged[key];

  if (
    fields.tasks &&
    previous?.tasks &&
    (!fields.conversation ||
      fields.conversation.id === previous.conversation?.id)
  ) {
    const previousById = new Map(previous.tasks.map((task) => [task.id, task]));
    merged.tasks = fields.tasks.map((task) => {
      const unchanged = previousById.get(task.id);
      return unchanged && sameTask(unchanged, task) ? unchanged : task;
    });
  } else if (taskUpdates && previous) {
    merged.tasks = mergeTaskUpdates(previous.tasks, taskUpdates);
  }
  if (usageUpdates && previous) {
    merged.usage = mergeUsage(previous, usageUpdates);
  }
  return merged;
}

function mergeTaskUpdates(tasks: Snapshot["tasks"], taskUpdates: NonNullable<SnapshotDelta["taskUpdates"]>) {
  const updatedById = new Map(taskUpdates.map((task) => [task.id, task]));
  const kept = tasks.filter((task) => {
    const update = updatedById.get(task.id);
    if (!update) return true;
    if (sameTask(task, update)) updatedById.set(task.id, task);
    return false;
  });
  return [...kept, ...updatedById.values()];
}

function mergeUsage(previous: Snapshot, usageUpdates: NonNullable<SnapshotDelta["usageUpdates"]>) {
  const usage = { ...previous.usage };
  for (const [id, value] of Object.entries(usageUpdates)) {
    if (value === null) delete usage[id];
    else usage[id] = value;
  }
  return usage;
}
