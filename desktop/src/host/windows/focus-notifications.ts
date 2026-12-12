import { t, variants } from "../../../../src/i18n/core";
import type { ChangedKeys } from "../../../../src/domain/changed-keys";
import type { TaskState } from "../../../../src/domain/types";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import type { NotificationSink } from "../ports/host-ports";
import {
  activeMainStates,
  activeTaskStates,
  activeWork,
} from "../sessions/session-activity";
const terminalTask = ["completed", "failed", "cancelled"];
const maxFinished = 64;

export interface WatchState {
  busy: boolean;
  taskSource: ChangedKeys;
  taskVersion: number;
  tasks: Map<string, TaskState>;
  permissions: Set<string>;
}

export interface FocusNotificationsContext<Session extends DesktopSession> {
  focused: boolean;
  readonly workingSince: Map<string, string>;
  readonly finished: Map<string, { finishedAt: string; unseen: boolean }>;
  readonly watched: WeakMap<Session, WatchState>;
  readonly core: Session;
  readonly notifications: boolean;
  readonly notificationSink: NotificationSink | undefined;
}

export function setFocused<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  focused: boolean,
): void {
  context.focused = focused;
}

export function isBusy<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  core: Session,
): boolean {
  return !!core.main.busy || activeMainStates.includes(core.main.state);
}

export function readWorkStartedAt(core: DesktopSession): number | undefined {
  const candidates: number[] = [];
  if (core.main.busy && core.main.startedAt)
    candidates.push(core.main.startedAt);
  for (const task of core.taskList.active.values()) {
    const at = Date.parse(task.startedAt ?? task.createdAt);
    if (Number.isFinite(at)) candidates.push(at);
  }
  for (const agent of core.nativeAgents) {
    if (agent.state === "running" && Number.isFinite(agent.startedAt))
      candidates.push(agent.startedAt);
  }
  return candidates.length ? Math.min(...candidates) : undefined;
}

export function workStartedAt<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  core: Session,
): string {
  const id = core.conversation.id;
  const startedAt = readWorkStartedAt(core);
  const existing = context.workingSince.get(id);
  const earliest = existing
    ? Math.min(Date.parse(existing), startedAt ?? Infinity)
    : startedAt ?? Date.now();
  const iso = new Date(earliest).toISOString();
  context.workingSince.set(id, iso);
  return iso;
}

export function recordFinished<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  id: string,
  unseen: boolean,
): void {
  context.workingSince.delete(id);
  context.core.store.setSessionSnoozed(id, false);
  context.finished.delete(id);
  context.finished.set(id, { finishedAt: new Date().toISOString(), unseen });
  while (context.finished.size > maxFinished) {
    const oldest = context.finished.keys().next().value;
    if (oldest === undefined) break;
    context.finished.delete(oldest);
  }
}

export function markSeen<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  id: string,
): void {
  const finishedRecord = context.finished.get(id);
  if (finishedRecord?.unseen)
    context.finished.set(id, { ...finishedRecord, unseen: false });
}

export function rememberState<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  core: Session,
): void {
  if (activeWork(core)) {
    context.finished.delete(core.conversation.id);
    workStartedAt(context, core);
  }
  context.watched.set(core, {
    busy: isBusy(context, core),
    taskSource: core.taskList.changes,
    taskVersion: core.taskList.changes.version,
    tasks: new Map(core.tasks.map((task) => [task.id, task.state])),
    permissions: new Set(core.permissions.map((permission) => permission.id)),
  });
}

export function checkNotifications<Session extends DesktopSession>(
  context: FocusNotificationsContext<Session>,
  core?: Session,
): void {
  if (!core || core.closing) return;
  const id = core.conversation.id;
  const wasWorking = context.workingSince.has(id);
  if (activeWork(core)) {
    context.finished.delete(id);
    workStartedAt(context, core);
  } else if (wasWorking && !core.switching && core === context.core) {
    recordFinished(context, id, false);
  }
  const previous = context.watched.get(core);
  if (!previous) {
    rememberState(context, core);
    return;
  }
  const busy = isBusy(context, core);
  const canNotify =
    !context.focused && context.notifications && !!context.notificationSink;
  const title = core.conversation.title;

  if (previous.busy && !busy && !core.switching && canNotify) {
    const body =
      core.notice && !variants("state.idle").includes(core.notice)
        ? core.notice
        : t("host.notifyTurnDone");
    context.notificationSink!.publish({ title, body });
  }
  previous.busy = busy;

  const { taskList } = core;
  const taskSource = taskList.changes;
  const changed =
    previous.taskSource === taskSource
      ? taskSource.since(previous.taskVersion)
      : undefined;
  previous.taskSource = taskSource;
  previous.taskVersion = taskSource.version;
  const updates = changed
    ? Array.from(changed, (id) => taskList.get(id)!)
    : taskList.all();
  for (const task of updates) {
    const before = previous.tasks.get(task.id);
    previous.tasks.set(task.id, task.state);
    if (
      before !== task.state &&
      (!before || activeTaskStates.includes(before)) &&
      terminalTask.includes(task.state) &&
      canNotify
    ) {
      const summary = task.prompt.trim().split("\n")[0]!.slice(0, 120);
      const state = t(`state.${task.state}`);
      const name = agentManifest(task.engine).name;
      context.notificationSink!.publish({
        title,
        body: summary ? `${name} · ${state}: ${summary}` : `${name} · ${state}`,
      });
    }
  }

  const permissions = new Set<string>();
  for (const permission of core.permissions) {
    permissions.add(permission.id);
    if (!previous.permissions.has(permission.id) && canNotify) {
      const question = permission.questions?.[0]?.question;
      const detail =
        question && question !== permission.title
          ? question
          : permission.detail;
      context.notificationSink!.publish({
        title,
        body: detail ? `${permission.title}: ${detail}` : permission.title,
      });
    }
  }
  previous.permissions = permissions;
}
