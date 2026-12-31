import { durationBetween } from "../../domain/task-metrics";
import type { StoredEvent } from "../../domain/types";
import { compositeKey, type MetricsScope } from "./scope";
import type { MetricsEvent } from "./types";
import type { ModelTally } from "./model-tally";
import { usageTally } from "./usage-buckets";

type EventOf<Kind> = Extract<MetricsEvent, { kind: Kind }>;

function emptyTally(scope: MetricsScope, models: ModelTally) {
  return {
    scope,
    models,
    usage: usageTally(scope, models),
    latestNative: new Map<string, StoredEvent<"subagent">>(),
    latestTools: new Map<string, StoredEvent<"tool">>(),
    calls: new Map<string, StoredEvent<"call">>(),
    permissions: {
      asked: 0,
      answered: 0,
      allowed: 0,
      denied: 0,
      questions: 0,
    },
    dictations: { count: 0, characters: 0, durationMs: 0, failed: 0 },
    errors: { count: 0, isApproximate: false },
  };
}

type Tally = ReturnType<typeof emptyTally>;

function addNativeAgent(tally: Tally, event: EventOf<"subagent">) {
  tally.latestNative.set(
    compositeKey(event.conversationId, event.actorId, event.data.id),
    event,
  );
}

function addTool(tally: Tally, event: EventOf<"tool">) {
  const key = compositeKey(event.conversationId, event.actorId, event.data.id);
  const previous = tally.latestTools.get(key);
  tally.latestTools.set(key, {
    ...event,
    data: {
      ...previous?.data,
      ...event.data,
      kind: event.data.kind ?? previous?.data.kind,
    },
  });
}

function addCall(tally: Tally, event: EventOf<"call">) {
  tally.calls.set(compositeKey(event.conversationId, event.actorId), event);
}

function addLegacyCall(tally: Tally, event: EventOf<"session">, projectId: string) {
  const callKey = compositeKey(event.conversationId, event.actorId);
  if (!event.actorId.startsWith("call:") || event.data.version) return;
  if (tally.calls.has(callKey)) return;
  tally.calls.set(callKey, {
    ...event,
    kind: "call",
    data: {
      version: 2,
      phase: "started",
      startedAt: event.at,
      engine: event.data.engine,
      projectId,
    },
  });
}

function addSession(tally: Tally, event: EventOf<"session">) {
  const meta = tally.scope.describe(event);
  if (!tally.scope.includes(meta.projectId, event.at)) return;
  if (meta.engine)
    tally.models.record({
      engine: meta.engine,
      projectId: meta.projectId,
      conversationId: event.conversationId,
      actorId: event.actorId,
      nativeId: meta.nativeId,
      model: meta.model,
      effort: meta.effort,
      isApproximate: !event.data.version,
    });
  addLegacyCall(tally, event, meta.projectId);
}

function addPermission(tally: Tally, event: EventOf<"permission">) {
  if (!tally.scope.includes(event.data.projectId, event.at)) return;
  const { permissions } = tally;
  if (event.data.phase === "asked") {
    permissions.asked++;
    if (event.data.isQuestion) permissions.questions++;
  } else {
    permissions.answered++;
    event.data.allow ? permissions.allowed++ : permissions.denied++;
  }
}

function addDictation(tally: Tally, event: EventOf<"dictation">) {
  const { scope, dictations } = tally;
  if (!scope.includes(scope.describe(event).projectId, event.at)) return;
  dictations.count++;
  dictations.characters += event.data.characters;
  dictations.durationMs +=
    durationBetween(event.data.startedAt, event.data.completedAt) ?? 0;
  if (event.data.outcome === "failed") dictations.failed++;
}

function addError(tally: Tally, event: EventOf<"error">) {
  const { scope, errors } = tally;
  const projectId = event.data.projectId ?? scope.describe(event).projectId;
  if (!scope.includes(projectId, event.at)) return;
  errors.count++;
  errors.isApproximate ||= !event.data.version;
}

type EventAdders = {
  [Kind in MetricsEvent["kind"]]?: (tally: Tally, event: EventOf<Kind>) => void;
};

const eventAdders: EventAdders = {
  usage: (tally, event) => tally.usage.add(event),
  subagent: addNativeAgent,
  tool: addTool,
  call: addCall,
  session: addSession,
  permission: addPermission,
  dictation: addDictation,
  error: addError,
};

export function eventTally(scope: MetricsScope, models: ModelTally) {
  const tally = emptyTally(scope, models);
  const add = (event: MetricsEvent) => {
    const { kind } = event;
    if (typeof kind !== "string" || !Object.hasOwn(eventAdders, kind)) return;
    const addEvent = eventAdders[kind] as
      | ((tally: Tally, event: MetricsEvent) => void)
      | undefined;
    addEvent?.(tally, event);
  };
  return { ...tally, add };
}
