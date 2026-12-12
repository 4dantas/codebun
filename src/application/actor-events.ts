import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { agentName, normalizeAgentName } from "../domain/agent-identity";
import type { ChangedKeys } from "../domain/changed-keys";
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
  ToolStep,
  Usage,
  UsageRecord,
} from "../domain/types";
import { normalizeUsage } from "../domain/usage";

const lastLine = (text?: string) =>
  text
    ?.trim()
    .split("\n")
    .filter((line) => line.trim())
    .at(-1)
    ?.slice(0, 200);
const keptFinishedNativeAgents = 50;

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
): void {
  if (event.type === "session") {
    if (actor.metrics) actor.metrics.nativeId = event.id;
    if (actor.task && event.id) {
      actor.task.nativeId = event.id;
      coordinator.saveTask(actor.task);
    }
    coordinator.recordSession(actor, event.id);
  } else if (event.type === "text") {
    actor.text += event.text;
    stream(coordinator, actor, "assistant", event.text);
  } else if (event.type === "image") {
    closeSegment(coordinator, actor);
    if (actor === coordinator.main) coordinator.turnHadSignal = true;
    coordinator.log(actor, `![${t("tool.image")}](<${pathToFileURL(event.path).href}>)`, "assistant");
  } else if (event.type === "reasoning") {
    stream(coordinator, actor, "reasoning", event.text);
  } else if (event.type === "tool") {
    recordToolActivity(coordinator, actor, event);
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
  event: Extract<EngineEvent, { type: "tool" }>,
): void {
  if (actor === coordinator.main) coordinator.turnHadSignal = true;
  const key = `${actor.id}:${event.id}`;
  const previous = coordinator.tools.get(key);
  const { targetIsAgent, ...toolEvent } = event;
  const target = targetIsAgent ? resolveAgentName(coordinator, event.target) : event.target;
  const step: ToolStep = {
    title: event.title || previous?.title || t("tool.generic"),
    state: event.state,
    kind: event.kind ?? previous?.kind,
    target: target ?? previous?.target,
    detail: event.detail ?? previous?.detail,
    server: event.server ?? previous?.server,
    progress: event.progress ?? previous?.progress,
  };
  coordinator.tools.delete(key);
  coordinator.tools.set(key, step);
  while (coordinator.tools.size > 200)
    coordinator.tools.delete(coordinator.tools.keys().next().value!);
  coordinator.store.event(coordinator.conversation.id, actor.id, "tool", {
    ...toolEvent,
    ...step,
    engine: actor.engine,
    projectId: actor.metrics?.projectId,
  });
  updateToolActivityRow(coordinator, actor, event.id, step);
  coordinator.notify();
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
  toolEventId: string,
  step: ToolStep,
): void {
  const displayedStep: ToolStep = {
    ...step,
    detail: /fail|error/i.test(step.state)
      ? lastLine(step.detail)
      : undefined,
  };
  const activityText = JSON.stringify(displayedStep);
  if (actor.busy) coordinator.activity.set(actor.id, { ...displayedStep, at: Date.now() });
  const activityRows = (actor.steps ??= new Map());
  const existingRowId = activityRows.get(toolEventId);
  if (existingRowId) coordinator.store.updateMessage(existingRowId, activityText);
  else {
    closeSegment(coordinator, actor);
    activityRows.set(
      toolEventId,
      coordinator.store.addMessage(
        coordinator.conversation.id,
        actor.id,
        "activity",
        activityText,
        actor.engine,
        coordinator.identity(actor),
      ),
    );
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
  coordinator.nativeAgents = previous
    ? coordinator.nativeAgents.map((knownAgent) => (knownAgent === previous ? agent : knownAgent))
    : [...coordinator.nativeAgents, agent];
  let finishedToRemove =
    coordinator.nativeAgents.filter((agent) => agent.state !== "running").length -
    keptFinishedNativeAgents;
  if (finishedToRemove > 0)
    coordinator.nativeAgents = coordinator.nativeAgents.filter(
      (agent) => agent.state === "running" || finishedToRemove-- <= 0,
    );
  coordinator.notify();
}

function recordUsage(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: Extract<EngineEvent, { type: "usage" }>,
): void {
  const nativeId = actor.metrics?.nativeId || actor.session?.id || undefined;
  const key = JSON.stringify([actor.engine, nativeId || actor.id]);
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
  coordinator.usageStreams.set(key, { actorId: actor.id, record });
  if (nativeId && previousUsageStream && previousUsageStream.actorId !== actor.id) {
    const staleUsage = coordinator.usage.get(previousUsageStream.actorId);
    if (staleUsage?.engine === actor.engine && staleUsage.nativeId === nativeId) {
      coordinator.usage.delete(previousUsageStream.actorId);
      coordinator.usageChanges.mark(previousUsageStream.actorId);
    }
  }
  const usage: Usage = {
    ...record.sessionTotal,
    engine: actor.engine,
    model: record.model,
    effort: record.effort,
    nativeId,
    source: record.source,
    cumulative: true,
    estimated: record.approximate,
    contextTokens: record.contextTokens,
    contextWindow: record.contextWindow,
  };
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
    80,
  );
}

function stream(
  coordinator: ActorEventsContext,
  actor: Actor,
  role: "assistant" | "reasoning",
  text: string,
): void {
  const sender = coordinator.identity(actor);
  if (
    actor.segment?.role === role &&
    actor.segment.sender.model === sender.model &&
    actor.segment.sender.effort === sender.effort
  )
    actor.segment.text += text;
  else {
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
  }
  scheduleFlush(coordinator);
}

export function closeSegment(coordinator: ActorEventsContext, actor: Actor): void {
  if (!actor.segment) return;
  if (actor.segment.text.length !== actor.segment.savedLength)
    coordinator.store.updateMessage(actor.segment.id, actor.segment.text);
  actor.segment = undefined;
}

export function resetTurn(coordinator: ActorEventsContext, actor: Actor): void {
  closeSegment(coordinator, actor);
  actor.text = "";
  actor.steps = new Map();
  actor.startedAt = Date.now();
}
