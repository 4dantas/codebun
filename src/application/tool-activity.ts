import { isDeepStrictEqual } from "node:util";
import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { isToolFailed, isToolRunning, isToolTerminal } from "../domain/tool-step";
import { toolFailureDetail } from "../domain/tool-diagnostics";
import type { EngineEvent, ToolActivity, ToolStep } from "../domain/types";
import { type ActorEventsContext, closeSegment } from "./actor-events";

const lastLine = (text?: string) =>
  text
    ?.trim()
    .split("\n")
    .filter((line) => line.trim())
    .at(-1)
    ?.slice(0, 200);

const MAX_RECENT_TOOL_STEPS = 200;

type ToolEvent = Extract<EngineEvent, { type: "tool" }>;

export function recordToolActivity(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: ToolEvent,
  receivedAt: number,
): void {
  const key = `${actor.id}:${event.id}`;
  const previous = coordinator.tools.get(key);
  const { targetIsAgent, ...toolEvent } = event;
  const target = targetIsAgent ? resolveAgentName(coordinator, event.target) : event.target;
  const resolvedEvent = { ...toolEvent, target };
  const step = { ...describeToolStep(resolvedEvent, previous), detail: event.detail ?? previous?.detail };
  if (actor === coordinator.main && !step.isGoalControl && /^(completed?|success|succeeded|done)$/i.test(step.state))
    coordinator.turnHadSignal = true;
  coordinator.tools.delete(key);
  coordinator.tools.set(key, step);
  while (coordinator.tools.size > MAX_RECENT_TOOL_STEPS)
    coordinator.tools.delete(coordinator.tools.keys().next().value!);
  coordinator.store.event(coordinator.conversation.id, actor.id, "tool", {
    ...toolEvent,
    ...step,
    engine: actor.engine,
    projectId: actor.metrics?.projectId,
  });
  const diagnostic = isToolFailed(event.state) && previous && /^in[_ -]?progress$/i.test(previous.state)
    ? event.detail ?? previous.detail
    : event.detail;
  updateToolActivityRow(coordinator, actor, { ...resolvedEvent, detail: diagnostic }, receivedAt);
  coordinator.notify();
}

function describeToolStep(event: ToolEvent, previous?: ToolStep): ToolStep {
  return {
    title: event.title || previous?.title || t("tool.generic"),
    state: event.state,
    kind: event.kind ?? previous?.kind,
    target: event.target ?? previous?.target,
    server: event.server ?? previous?.server,
    isGoalControl: event.isGoalControl ?? previous?.isGoalControl,
    progress: event.progress ?? previous?.progress,
  };
}

function resolveAgentName(
  coordinator: ActorEventsContext,
  target: string | undefined,
): string | undefined {
  return (target && coordinator.actors.get(target)?.name) || target;
}

function updateToolActivityRow(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: ToolEvent,
  receivedAt: number,
): void {
  const activities = (actor.toolActivityRows ??= new Map());
  const previous = activities.get(event.id);
  const isTerminal = isToolTerminal(event.state);
  if (previous && isToolTerminal(previous.step.state) && !isTerminal) return;

  const startedAt = previous?.startedAt ?? (isToolRunning(event.state) ? receivedAt : undefined);
  const durationMs = previous?.step.durationMs ?? (isTerminal && startedAt !== undefined
    ? Math.round(receivedAt - startedAt)
    : undefined);
  const step = describeToolStep(event, previous?.step);
  const detail = isToolFailed(event.state) ? activityFailureDetail(event, previous?.step) : undefined;
  const path = event.path ?? previous?.step.path;
  const activity: ToolActivity = {
    ...step,
    detail,
    durationMs,
    path,
    line: event.line ?? (path === previous?.step.path ? previous?.step.line : undefined),
  };
  if (previous && isDeepStrictEqual(previous.step, activity)) return;
  const activityText = JSON.stringify(activity);
  if (actor.busy)
    coordinator.activity.set(actor.id, { ...step, detail: lastLine(detail), at: Date.now() });
  if (previous) coordinator.store.updateMessage(previous.messageId, activityText);
  const messageId = previous?.messageId ?? addToolActivityRow(coordinator, actor, activityText);
  activities.set(event.id, { messageId, startedAt, step: activity });
}

function activityFailureDetail(event: ToolEvent, previous?: ToolStep): string | undefined {
  return event.detail === undefined ? previous?.detail : toolFailureDetail(event.detail);
}

function addToolActivityRow(coordinator: ActorEventsContext, actor: Actor, text: string): number {
  closeSegment(coordinator, actor);
  return coordinator.store.addMessage(coordinator.conversation.id, actor.id, {
    role: "activity",
    content: text,
    engine: actor.engine,
    sender: coordinator.identity(actor),
  });
}

export function endToolActivities(coordinator: ActorEventsContext, actor: Actor): void {
  if (coordinator.writes.pending || Array.from(actor.toolActivityRows?.values() ?? []).some(({ step }) => !isToolTerminal(step.state)))
    coordinator.writes.run(() => cancelOpenToolActivities(coordinator, actor), true);
}

export function cancelOpenToolActivities(coordinator: ActorEventsContext, actor: Actor): void {
  let didCancel = false;
  for (const activity of actor.toolActivityRows?.values() ?? []) {
    if (isToolTerminal(activity.step.state)) continue;
    activity.step = { ...activity.step, state: "cancelled" };
    coordinator.store.updateMessage(activity.messageId, JSON.stringify(activity.step));
    didCancel = true;
  }
  if (didCancel) coordinator.notify();
}
