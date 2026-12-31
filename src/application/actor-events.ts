import { pathToFileURL } from "node:url";
import { t } from "../i18n/core";
import type { NativeAgentConversations } from "./native-agent-conversations";
import type { Actor } from "./actor";
import type { ChangedKeys } from "../domain/changed-keys";
import type { OrderedWrites } from "./ordered-writes";
import type { CoordinatorStore } from "../ports/persistence";
import type { Conversation, AgentFileWrite, EngineEvent, EngineId, EventData, Message, NativeAgent, Task, ToolStep, TurnResult, Usage, UsageRecord } from "../domain/types";
import { markFirstText } from "./reply-metrics";
import { recordToolActivity, endToolActivities, cancelOpenToolActivities } from "./tool-activity";
import { recordNativeAgent } from "./native-agent-events";
import { recordUsage } from "./usage-events";

export { endToolActivities } from "./tool-activity";
export { restoreUsage } from "./usage-events";
export { endNativeAgents } from "./native-agent-events";

const STREAM_FLUSH_INTERVAL_MS = 80;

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
    recordSessionStart(coordinator, actor, event.id);
  } else if (event.type === "text") {
    markFirstText(actor, event.text, receivedAt);
    actor.text += event.text;
    stream(coordinator, actor, "assistant", event.text);
  } else if (event.type === "image") {
    recordImage(coordinator, actor, event.path);
  } else if (event.type === "reasoning") {
    stream(coordinator, actor, "reasoning", event.text);
  } else if (event.type === "tool") {
    recordToolActivity(coordinator, actor, event, receivedAt);
  } else if (event.type === "subagent") {
    recordNativeAgent(coordinator, actor, event);
  } else if (event.type === "plan") {
    recordPlan(coordinator, actor, event);
  } else if (event.type === "compacted") {
    recordCompaction(coordinator, actor);
  } else if (event.type === "usage") {
    recordUsage(coordinator, actor, event);
  } else if (event.type === "notice") {
    recordNotice(coordinator, actor, event.text);
  }
}

function recordSessionStart(coordinator: ActorEventsContext, actor: Actor, sessionId: string) {
  if (actor.metrics) actor.metrics.nativeId = sessionId;
  if (actor.task && sessionId) {
    actor.task.nativeId = sessionId;
    coordinator.saveTask(actor.task);
  }
  coordinator.recordSession(actor, sessionId);
}

function recordImage(coordinator: ActorEventsContext, actor: Actor, path: string) {
  closeSegment(coordinator, actor);
  if (actor === coordinator.main) coordinator.turnHadSignal = true;
  coordinator.log(actor, `![${t("tool.image")}](<${pathToFileURL(path).href}>)`, "assistant");
}

function recordPlan(
  coordinator: ActorEventsContext,
  actor: Actor,
  event: Extract<EngineEvent, { type: "plan" }>,
) {
  if (actor === coordinator.main) {
    coordinator.plan = event.text;
    coordinator.store.setPreference(`plan:${coordinator.conversation.id}`, event.text);
  }
  coordinator.store.event(coordinator.conversation.id, actor.id, "plan", event);
  coordinator.notify();
}

function recordCompaction(coordinator: ActorEventsContext, actor: Actor) {
  actor.compactions = (actor.compactions ?? 0) + 1;
  if (actor !== coordinator.main) return;
  actor.needsHandoff = true;
  actor.handoffAfter = 0;
  actor.goalContext = undefined;
  actor.conversationContext = undefined;
  const sessionId = actor.session?.id;
  if (!sessionId) return;
  for (const kind of ["conversation-context", "goal-context"])
    coordinator.store.setPreference(`${kind}:${coordinator.conversation.id}:${actor.engine}:${sessionId}`, "");
}

function recordNotice(coordinator: ActorEventsContext, actor: Actor, text: string) {
  if (actor !== coordinator.attendant) coordinator.notice = text;
  coordinator.log(actor, text);
}

export async function runActorTurn(coordinator: ActorEventsContext, actor: Actor, prompt: string): Promise<TurnResult> {
  try {
    return await actor.session!.turn(prompt);
  } finally {
    endToolActivities(coordinator, actor);
  }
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
      { role, content: text, engine: actor.engine, sender },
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
