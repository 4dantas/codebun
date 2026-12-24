import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { t } from "../i18n/core";
import type { NativeAgentConversations } from "./native-agent-conversations";
import type { Actor } from "./actor";
import { agentName, normalizeAgentName } from "../domain/agent-identity";
import type { ChangedKeys } from "../domain/changed-keys";
import { isToolFailed, isToolRunning, isToolTerminal } from "../domain/tool-step";
import { toolFailureDetail } from "../domain/tool-diagnostics";
import type { OrderedWrites } from "./ordered-writes";
import type { CoordinatorStore } from "../ports/persistence";
import type {
  Conversation,
  AgentFileWrite,
  EngineEvent,
  EngineId,
  EventData,
  Message,
  NativeAgent,
  Task,
  ToolActivity,
  ToolStep,
  TurnResult,
  Usage,
  UsageRecord,
} from "../domain/types";
import { addReplyUsage, markFirstText } from "./reply-metrics";
import { normalizeUsage } from "../domain/usage";

const lastLine = (text?: string) =>
  text
    ?.trim()
    .split("\n")
    .filter((line) => line.trim())
    .at(-1)
    ?.slice(0, 200);
const keptFinishedNativeAgents = 50;
const MAX_RECENT_TOOL_STEPS = 200;
const STREAM_FLUSH_INTERVAL_MS = 80;
type ToolEvent = Extract<EngineEvent, { type: "tool" }>;

export interface ActorEventsContext {
  saveTask: (task: Task) => void;
  recordSession: (
    actor: Actor,
    id: string,
    probe?: EventData["session"]["probe"],
  ) => void;
  readonly main: Actor;
  turnHadSignal: boolean;
  readonly tools: Map<string, ToolStep>;
  readonly store: CoordinatorStore;
  readonly conversation: Conversation;
  readonly activity: Map<string, ToolStep & { at: number }>;
  identity: (actor: Actor) => NonNullable<Message["sender"]>;
  notify: () => void;
  nativeAgents: NativeAgent[];
  readonly nativeAgentConversations: NativeAgentConversations;
  plan: string;
  readonly usageStreams: Map<string, { actorId: string; record: UsageRecord }>;
  readonly usage: Map<string, Usage>;
  readonly usageChanges: ChangedKeys;
  readonly attendant: Actor | undefined;
  notice: string;
  log: (
    actor: Actor,
    text: string,
    role?: "system" | "user" | "tool" | "assistant",
    engine?: EngineId,
    sender?: Message["sender"],
  ) => void;
  flushTimer: NodeJS.Timeout | undefined;
  readonly actors: Map<string, Actor>;
  readonly writes: OrderedWrites;
}

export function fileWrite(
  conversationId: string,
  actor: Actor,
  event: Extract<EngineEvent, { type: "fileWrite" }>,
): AgentFileWrite {
  return {
    conversationId,
    actorId: actor.id,
    ...(actor.task ? { taskId: actor.task.id } : {}),
    sessionId: event.sessionId,
    path: event.path,
    before: event.before,
    after: event.after,
    ...(actor.startedAt ? { turnStartedAt: actor.startedAt } : {}),
    at: Date.now(),
  };
}

export function event(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: EngineEvent,
  receivedAt: number,
): void {
  if (event.type === "session") {
    if (actor.metrics) actor.metrics.nativeId = event.id;
    if (actor.task && event.id) {
      actor.task.nativeId = event.id;
      coordinator.saveTask(actor.task);
    }
    coordinator.recordSession(actor, event.id);
  } else if (event.type === "text") {
    markFirstText(actor, event.text, receivedAt);
    actor.text += event.text;
    stream(coordinator, actor, "assistant", event.text);
  } else if (event.type === "image") {
    closeSegment(coordinator, actor);
    if (actor === coordinator.main) coordinator.turnHadSignal = true;
    coordinator.log(actor, `![${t("tool.image")}](<${pathToFileURL(event.path).href}>)`, "assistant");
  } else if (event.type === "reasoning") {
    stream(coordinator, actor, "reasoning", event.text);
  } else if (event.type === "tool") {
    recordToolActivity(coordinator, actor, event, receivedAt);
  } else if (event.type === "subagent") {
    recordNativeAgent(coordinator, actor, event);
  } else if (event.type === "plan") {
    if (actor === coordinator.main) {
      coordinator.plan = event.text;
      coordinator.store.setPreference(`plan:${coordinator.conversation.id}`, event.text);
    }
    coordinator.store.event(coordinator.conversation.id, actor.id, "plan", event);
    coordinator.notify();
  } else if (event.type === "compacted") {
    actor.compactions = (actor.compactions ?? 0) + 1;
    if (actor === coordinator.main) {
      actor.needsHandoff = true;
      actor.handoffAfter = 0;
      actor.goalContext = undefined;
      actor.conversationContext = undefined;
      const id = actor.session?.id;
      if (id)
        for (const kind of ["conversation-context", "goal-context"])
          coordinator.store.setPreference(`${kind}:${coordinator.conversation.id}:${actor.engine}:${id}`, "");
    }
  } else if (event.type === "usage") {
    recordUsage(coordinator, actor, event);
  } else if (event.type === "notice") {
    if (actor !== coordinator.attendant) coordinator.notice = event.text;
    coordinator.log(actor, event.text);
  }
}

function recordToolActivity(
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
  return coordinator.store.addMessage(coordinator.conversation.id, actor.id, "activity", text, actor.engine, coordinator.identity(actor));
}

export function endToolActivities(coordinator: ActorEventsContext, actor: Actor): void {
  if (coordinator.writes.pending || Array.from(actor.toolActivityRows?.values() ?? []).some(({ step }) => !isToolTerminal(step.state)))
    coordinator.writes.run(() => cancelOpenToolActivities(coordinator, actor), true);
}

function cancelOpenToolActivities(coordinator: ActorEventsContext, actor: Actor): void {
  let didCancel = false;
  for (const activity of actor.toolActivityRows?.values() ?? []) {
    if (isToolTerminal(activity.step.state)) continue;
    activity.step = { ...activity.step, state: "cancelled" };
    coordinator.store.updateMessage(activity.messageId, JSON.stringify(activity.step));
    didCancel = true;
  }
  if (didCancel) coordinator.notify();
}

export async function runActorTurn(coordinator: ActorEventsContext, actor: Actor, prompt: string): Promise<TurnResult> {
  try {
    return await actor.session!.turn(prompt);
  } finally {
    endToolActivities(coordinator, actor);
  }
}

function recordNativeAgent(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: Extract<EngineEvent, { type: "subagent" }>,
): void {
  const now = Date.now();
  const previous = coordinator.nativeAgents.find(
    (agent) => agent.actorId === actor.id && agent.id === event.id,
  );
  const agent: NativeAgent = {
    id: event.id,
    actorId: actor.id,
    engine: actor.engine,
    name: normalizeAgentName(event.name)
      ? agentName({ id: event.id, name: event.name })
      : previous?.name || agentName({ id: event.id }),
    title: event.title || previous?.title || t("tool.subagent"),
    state: event.state,
    detail: event.detail ?? previous?.detail,
    background: event.background ?? previous?.background,
    startedAt: previous?.startedAt ?? now,
    updatedAt: now,
    completedAt:
      event.state === "running" ? undefined : (previous?.completedAt ?? now),
  };
  if (
    !previous ||
    previous.state !== agent.state ||
    previous.background !== agent.background ||
    previous.name !== agent.name
  )
    coordinator.store.event(coordinator.conversation.id, actor.id, "subagent", {
      ...agent,
      version: 2,
      projectId:
        actor.metrics?.projectId ?? coordinator.conversation.workspace.activeRootId,
      nativeId: actor.metrics?.nativeId || actor.session?.id || undefined,
    });
  coordinator.nativeAgentConversations.record(coordinator.conversation.id, agent, event);
  coordinator.nativeAgents = previous
    ? coordinator.nativeAgents.map((knownAgent) => (knownAgent === previous ? agent : knownAgent))
    : [...coordinator.nativeAgents, agent];
  let finishedToRemove =
    coordinator.nativeAgents.filter((agent) => agent.state !== "running").length -
    keptFinishedNativeAgents;
  if (finishedToRemove > 0) {
    coordinator.nativeAgents = coordinator.nativeAgents.filter(
      (agent) => agent.state === "running" || finishedToRemove-- <= 0,
    );
    coordinator.nativeAgentConversations.retain(coordinator.nativeAgents);
  }
  coordinator.notify();
}

function sessionUsage(record: UsageRecord, engine: EngineId, nativeId: string | undefined): Usage {
  return {
    ...record.sessionTotal,
    engine,
    model: record.model,
    effort: record.effort,
    nativeId,
    source: record.source,
    cumulative: true,
    estimated: record.approximate,
    contextTokens: record.contextTokens,
    contextWindow: record.contextWindow,
  };
}

const usageStreamKey = (engine: EngineId, sessionIdentity: string) =>
  JSON.stringify([engine, sessionIdentity]);

export function restoreUsage(
  saved: { actorId: string; record: UsageRecord }[],
  main: Actor,
  activeNativeId: string | undefined,
): { usageByActor: Map<string, Usage>; usageStreams: ActorEventsContext["usageStreams"] } {
  const latestByStream: ActorEventsContext["usageStreams"] = new Map();
  for (const entry of saved) {
    const key = usageStreamKey(entry.record.engine, entry.record.nativeId || entry.actorId);
    latestByStream.delete(key);
    latestByStream.set(key, entry);
  }
  const principals = [...latestByStream.values()].filter(
    ({ actorId, record }) => actorId.startsWith("principal:") && record.engine === main.engine,
  );
  const resumedActorId = (
    principals.find(({ record }) => !!activeNativeId && record.nativeId === activeNativeId) ?? principals.at(-1)
  )?.actorId;
  const usageByActor = new Map<string, Usage>();
  const usageStreams: ActorEventsContext["usageStreams"] = new Map();
  for (const [key, { actorId, record }] of latestByStream) {
    const restoredActorId = actorId === resumedActorId ? main.id : actorId;
    usageByActor.set(restoredActorId, sessionUsage(record, record.engine, record.nativeId));
    if (record.nativeId) usageStreams.set(key, { actorId: restoredActorId, record });
  }
  return { usageByActor, usageStreams };
}

function recordUsage(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: Extract<EngineEvent, { type: "usage" }>,
): void {
  const nativeId = actor.metrics?.nativeId || actor.session?.id || undefined;
  const key = usageStreamKey(actor.engine, nativeId || actor.id);
  const previousUsageStream = coordinator.usageStreams.get(key);
  const previous =
    previousUsageStream?.record ??
    (nativeId
      ? coordinator.store.usageBaseline(
          coordinator.conversation.id,
          actor.id,
          actor.engine,
          nativeId,
          actor.metrics?.origin ?? "",
        )
      : undefined);
  const record = normalizeUsage(event.usage, previous, {
    engine: actor.engine,
    projectId:
      actor.metrics?.projectId ?? coordinator.conversation.workspace.activeRootId,
    nativeId,
    model: actor.session?.capabilities.selectedModel ?? actor.metrics?.model,
    effort: actor.session?.capabilities.effort ?? actor.metrics?.effort,
  });
  addReplyUsage(actor, record);
  const goal = coordinator.conversation.goal;
  if (coordinator.conversation.mode === "goal" && goal?.status === "active" && goal.budget) {
    const { inputTokens = 0, outputTokens = 0, costUsd } = record.delta;
    goal.tokens = (goal.tokens ?? 0) + inputTokens + outputTokens;
    goal.costUsd = (goal.costUsd ?? 0) + (costUsd ?? 0);
  }
  coordinator.usageStreams.set(key, { actorId: actor.id, record });
  if (nativeId && previousUsageStream && previousUsageStream.actorId !== actor.id) {
    const staleUsage = coordinator.usage.get(previousUsageStream.actorId);
    if (staleUsage?.engine === actor.engine && staleUsage.nativeId === nativeId) {
      coordinator.usage.delete(previousUsageStream.actorId);
      coordinator.usageChanges.mark(previousUsageStream.actorId);
    }
  }
  const usage = sessionUsage(record, actor.engine, nativeId);
  if (!isDeepStrictEqual(coordinator.usage.get(actor.id), usage)) {
    coordinator.usage.set(actor.id, usage);
    coordinator.usageChanges.mark(actor.id);
  }
  if (!previous || Object.keys(record.delta).length || record.models)
    coordinator.store.event(coordinator.conversation.id, actor.id, "usage", record);
  coordinator.notify();
}

export function endNativeAgents(
  coordinator: ActorEventsContext,
  actor: Actor,
  all = false,
): void {
  const ended = (agent: NativeAgent) =>
    agent.actorId === actor.id &&
    agent.state === "running" &&
    (all || !agent.background);
  const cancelled = coordinator.nativeAgents.filter(ended);
  if (!cancelled.length) return;
  const now = Date.now();
  coordinator.nativeAgents = coordinator.nativeAgents.map((agent) =>
    ended(agent)
      ? { ...agent, state: "cancelled", updatedAt: now, completedAt: now }
      : agent,
  );
  for (const agent of cancelled)
    coordinator.store.event(coordinator.conversation.id, actor.id, "subagent", {
      ...agent,
      state: "cancelled",
      updatedAt: now,
      completedAt: now,
      version: 2,
      projectId:
        actor.metrics?.projectId ?? coordinator.conversation.workspace.activeRootId,
      nativeId: actor.metrics?.nativeId || actor.session?.id || undefined,
    });
  coordinator.notify();
}

export function flushAvailable(coordinator: ActorEventsContext): boolean {
  clearTimeout(coordinator.flushTimer);
  coordinator.flushTimer = undefined;
  const unsavedSegments = [];
  for (const actor of coordinator.actors.values())
    if (
      actor.segment &&
      actor.segment.text.length !== actor.segment.savedLength
    )
      unsavedSegments.push(actor.segment);
  if (coordinator.writes.pending || !coordinator.store.flushMessages(unsavedSegments, false))
    return false;
  for (const segment of unsavedSegments) segment.savedLength = segment.text.length;
  coordinator.notify();
  return true;
}

function scheduleFlush(coordinator: ActorEventsContext): void {
  coordinator.flushTimer ??= setTimeout(
    () => void (flushAvailable(coordinator) || scheduleFlush(coordinator)),
    STREAM_FLUSH_INTERVAL_MS,
  );
}

function stream(
  coordinator: ActorEventsContext,
  actor: Actor,
  role: "assistant" | "reasoning",
  text: string,
): void {
  if (!text) return;
  const sender = coordinator.identity(actor);
  if (
    actor.segment?.role === role &&
    actor.segment.sender.model === sender.model &&
    actor.segment.sender.effort === sender.effort
  ) {
    actor.segment.text += text;
    scheduleFlush(coordinator);
    return;
  }
  closeSegment(coordinator, actor);
  actor.segment = {
    role,
    text,
    savedLength: text.length,
    sender,
    id: coordinator.store.addMessage(
      coordinator.conversation.id,
      actor.id,
      role,
      text,
      actor.engine,
      sender,
    ),
  };
  coordinator.notify();
}

export function closeSegment(coordinator: ActorEventsContext, actor: Actor): void {
  if (!actor.segment) return;
  if (actor.segment.text.length !== actor.segment.savedLength)
    coordinator.store.updateMessage(actor.segment.id, actor.segment.text);
  actor.segment = undefined;
}

export function resetTurn(coordinator: ActorEventsContext, actor: Actor): void {
  closeSegment(coordinator, actor);
  cancelOpenToolActivities(coordinator, actor);
  actor.text = "";
  actor.toolActivityRows = new Map();
  actor.startedAt = Date.now();
}
