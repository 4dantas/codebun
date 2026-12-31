import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { agentName, normalizeAgentName } from "../domain/agent-identity";
import type { EngineEvent, NativeAgent } from "../domain/types";
import { type ActorEventsContext } from "./actor-events";

const keptFinishedNativeAgents = 50;

export function recordNativeAgent(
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
