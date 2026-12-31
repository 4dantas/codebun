import { agentLabel } from "../domain/agent-identity";
import { type Task, type Message } from "../domain/types";
import { reportPreview, sharedPreviewSize } from "./task-reports";

interface ReportBudget {
  task: number;
  tasks: number;
}

function reportMessages(tasks: Task[], messages: Message[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const latest = new Map<string, Message>();
  const matched = new Map<number, Task>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const task = byId.get(message.sender?.id ?? message.actorId);
    if (!task || message.text !== (task.result || task.error)) continue;
    if (
      message.actorId !== task.id &&
      !message.actorId.startsWith("principal:")
    )
      continue;
    latest.set(task.id, message);
    matched.set(message.id, task);
  }
  return { latest, matched };
}

function reportBody(task: Task, message: Message | undefined, limit: number) {
  const preview = reportPreview(task.result || task.error || "", limit);
  if (!message) return preview;
  return `[${message.id} assistant ${agentLabel(message.sender ?? task)}] ${preview}`;
}

export function summarizeReports(
  tasks: Task[],
  messages: Message[],
  limits: ReportBudget,
  pendingReports?: ReadonlyMap<string, string>,
) {
  const { latest, matched } = reportMessages(tasks, messages);
  const included = new Set(pendingReports?.keys());
  const summaries: string[] = [];
  let remaining = limits.tasks;
  for (const task of [...tasks].reverse()) {
    const body = included.has(task.id)
      ? ""
      : reportBody(task, latest.get(task.id), limits.task);
    const summary = `${agentLabel(task)} (id=${task.id}) ${task.state} root=${task.rootId}
${body}`;
    remaining -= summary.length + 1;
    if (remaining < 0) break;
    summaries.unshift(summary);
    included.add(task.id);
  }
  const recent = messages.flatMap((message) => {
    const task = matched.get(message.id);
    if (!task) return [message];
    if (included.has(task.id) || latest.get(task.id) !== message) return [];
    return [
      {
        ...message,
        text: `(id=${task.id}) ${reportPreview(message.text, sharedPreviewSize)}`,
      },
    ];
  });
  return { recent, text: summaries.join("\n") };
}
