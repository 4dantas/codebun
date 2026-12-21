import type { Conversation, EventData, Task } from "../../domain/types";
import type { MetricsEvent, MetricsInput } from "./types";
import type { MetricsFilter } from "../../domain/metrics";

export const compositeKey = (...parts: unknown[]) => JSON.stringify(parts);

export const isInRange = (at: string, filter: MetricsFilter) =>
  (!filter.since || at >= filter.since) && (!filter.until || at < filter.until);

export function metricsScope(
  input: MetricsInput,
  events: readonly MetricsEvent[],
  filter: MetricsFilter,
) {
  const conversations = new Map<string, Conversation>(
    input.conversations.map((conversation) => [conversation.id, conversation]),
  );
  const tasks = new Map<string, Task>(
    input.tasks.map((task) => [task.id, task]),
  );
  const sessions = new Map<string, EventData["session"]>();
  for (const event of events)
    if (event.kind === "session") {
      const key = compositeKey(event.conversationId, event.actorId);
      const known = sessions.get(key);
      sessions.set(key, { ...known, ...event.data, id: event.data.id || known?.id || "" });
    }
  const describe = (event: MetricsEvent) => {
    const conversation = conversations.get(event.conversationId);
    const task = tasks.get(event.actorId);
    const session = sessions.get(
      compositeKey(event.conversationId, event.actorId),
    );
    return {
      engine: session?.engine ?? task?.engine ?? conversation?.engine,
      model:
        session?.capabilities?.selectedModel ??
        task?.model ??
        conversation?.model,
      effort:
        session?.capabilities?.effort ?? task?.effort ?? conversation?.effort,
      nativeId: session?.id || task?.nativeId,
      projectId:
        session?.projectId ??
        task?.rootId ??
        conversation?.workspace.activeRootId ??
        conversation?.workspace.id ??
        "unknown",
    };
  };
  const includes = (projectId: string, at: string) =>
    (!filter.projectId || filter.projectId === projectId) &&
    isInRange(at, filter);
  return { describe, includes };
}

export type MetricsScope = ReturnType<typeof metricsScope>;
