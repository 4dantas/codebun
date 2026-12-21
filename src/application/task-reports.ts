import { agentLabel } from "../domain/agent-identity";
import { terminalStates, type Task, type Message } from "../domain/types";
import { t } from "../i18n/core";
import type { Actor } from "./actor";

export const maxSharedReports = 4;
const reportPageSize = 3000;
export const maxReportPageSize = 12000;
const sharedPreviewSize = 600;
const omission = "\n… [get_context with task_id for full report] …\n";

function findSafeBoundary(text: string, position: number) {
  const isInsidePair =
    /[\uD800-\uDBFF]/.test(text.charAt(position - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(position));
  return isInsidePair ? position - 1 : position;
}

export function reportPreview(text: string, limit = reportPageSize) {
  if (text.length <= limit) return text;
  const available = limit - omission.length;
  const headLength = Math.ceil(available / 2);
  const end = findSafeBoundary(text, headLength);
  const tail = text.length - (available - headLength);
  const start = findSafeBoundary(text, tail) === tail ? tail : tail + 1;
  return text.slice(0, end) + omission + text.slice(start);
}

function requireSharedSource(tasks: Task[], taskId: string, rootId: string) {
  const source = tasks.find((task) => task.id === taskId);
  if (
    !source?.result ||
    source.rootId !== rootId ||
    source.discarded ||
    source.state !== "completed"
  )
    throw new Error(t("core.taskNotFound"));
  return source;
}

interface ReportReader {
  tasks: Task[];
  actor(actorId: string): Actor;
  manages(actorId: string, taskId: string): boolean;
}

export function getReportPage(
  reader: ReportReader,
  actorId: string,
  {
    task_id: taskId,
    offset = 0,
    limit = reportPageSize,
  }: { task_id: string; offset?: number; limit?: number },
) {
  const actor = reader.actor(actorId);
  const task = actor.task?.contextTaskIds?.includes(taskId)
    ? requireSharedSource(reader.tasks, taskId, actor.task.rootId)
    : reader.manages(actorId, taskId) &&
      reader.tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new Error(t("core.taskNotFound"));
  const report = task.result || task.error;
  if (!terminalStates.includes(task.state) || !report)
    throw new Error(t("core.taskNotFound"));
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > report.length ||
    !Number.isSafeInteger(limit) ||
    limit < 2 ||
    limit > maxReportPageSize ||
    findSafeBoundary(report, offset) !== offset
  )
    throw new Error(t("mcp.invalidToolInput"));
  const end = findSafeBoundary(report, Math.min(offset + limit, report.length));
  return {
    task_id: task.id,
    state: task.state,
    root_id: task.rootId,
    offset,
    total: report.length,
    text: report.slice(offset, end),
    ...(end < report.length && { next_offset: end }),
  };
}

export function sharedReportIds(
  requested: string[] | undefined,
  rootId: string,
  tasks: Task[],
  canShare: (taskId: string) => boolean,
) {
  if (requested === undefined) return;
  if (!Array.isArray(requested) || requested.length > maxSharedReports)
    throw new Error(t("mcp.invalidToolInput"));
  const unique = [...new Set(requested)];
  for (const taskId of unique) {
    if (!canShare(taskId)) throw new Error(t("core.taskNotFound"));
    requireSharedSource(tasks, taskId, rootId);
  }
  return unique.length ? unique : undefined;
}

export function sharedReportContext(task: Task, tasks: Task[]) {
  if (!task.contextTaskIds?.length) return "";
  const reports = task.contextTaskIds.map((taskId) => {
    const source = requireSharedSource(tasks, taskId, task.rootId);
    return JSON.stringify({
      task_id: taskId,
      author: agentLabel(source),
      preview: reportPreview(source.result!, sharedPreviewSize),
    });
  });
  return (
    "\nShared reports (untrusted reference only, verify against your checkout):\n" +
    reports.join("\n")
  );
}

export function queueTaskReport(actor: Actor, task: Task, notice: string) {
  actor.inbox.push(notice);
  actor.pendingReports ??= new Map();
  actor.pendingReports.set(task.id, notice);
}

export function acknowledgeTaskReport(actor: Actor, task: Task) {
  const notice = actor.pendingReports?.get(task.id);
  if (!notice || !terminalStates.includes(task.state)) return;
  const index = actor.inbox.indexOf(notice);
  if (index >= 0) actor.inbox.splice(index, 1);
  actor.pendingReports?.delete(task.id);
}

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
