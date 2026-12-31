import type { Locale } from "../../../../src/i18n";
import { isDeepStrictEqual } from "node:util";
import type { patchStats } from "../../../../src/application/best-of-n";
import type { ChangedKeys } from "../../../../src/domain/changed-keys";
import type { StoredSession } from "../../../../src/ports/persistence";
import type { NativeAgent } from "../../../../src/domain/types";
import {
  type ChangeSet,
  type EngineId,
  type ModelOption,
} from "../../../../src/domain/types";
import type { AgentUpdate, AppUpdate } from "../../../../src/domain/updates";
import { AgentConnections } from "../../../../src/application/agent-connections";
import type { AgentConnectionStatus } from "../../../../src/domain/agent-connections";
import type { RtkStatus } from "../../../../src/domain/rtk";
import type { DesktopSession } from "../ports/session-port";
import { FeatureServices } from "../../features/kernel/services";
import type {
  CommandInput,
  Message,
  Snapshot,
  SnapshotDelta,
  TranscriptDelta,
} from "../../contracts/protocol";
import { Btw } from "./btw";
import type { HostOptions, TerminalPort } from "../ports/host-ports";
import { type Parked } from "./session-activity";
import { Voice } from "../voice/voice";
import { taskSummary } from "./session-snapshot";
import { sessionsDelta } from "./session-list";
export { transcript, loadEarlierMessages, readTranscriptAppend } from "./transcript-projection";
export { hasExpiredSnoozes, sessionList, sessionsDelta } from "./session-list";

interface CollectionVersion {
  source: ChangedKeys;
  version: number;
}
export interface SentCollections {
  tasks?: CollectionVersion;
  usage?: CollectionVersion;
}

export interface TranscriptRead<Session extends DesktopSession> {
  store: Session["store"];
  conversationId: string;
  writes: number;
  ids: number[];
  appendableRows: Map<number, Message>;
  sequence: number;
  limit: number;
}

export interface SessionProjectionContext<Session extends DesktopSession> {
  snapshot(full: boolean): Snapshot;
  delta(snapshot: Snapshot): SnapshotDelta | undefined;
  transcript(): TranscriptDelta;
  readonly core: Session;
  readonly notifications: boolean;
  sessionRevision: () => number;
  heldElsewhere(id: string, local?: Session): boolean;
  readonly polledForeignRevision: number;
  storedSessions:
    | {
        key: string;
        store: Session["store"];
        rows: StoredSession[];
        holders: number[];
      }
    | undefined;
  readonly parked: Map<string, Parked<Session>>;
  readonly finishedConversations: Map<
    string,
    { finishedAt: string; unseen: boolean }
  >;
  workStartedAt: (core: Session) => string;
  sentSessionsFingerprint: string;
  sentSessionRows: Map<string, string>;
  sentSessionOrder: string;
  readonly sentCollections: SentCollections;
  sentNativeAgents: NativeAgent[] | undefined;
  readonly sentKeys: Map<keyof Snapshot, unknown>;
  readonly swapsInProgress: number;
  readonly options: HostOptions;
  readonly voice: Voice;
  readonly pendingSettings:
    { core: Session; settings: CommandInput<"configure"> } | undefined;
  readonly locale: Locale;
  readonly spaces: import("../sessions/project-spaces").WindowSpaces;
  readonly isWelcomeScreen: boolean;
  pickerModels: (
    core: Session,
    engine: EngineId,
    models?: ModelOption[],
  ) => ModelOption[];
  readonly updates: AgentUpdate[];
  readonly appUpdate: AppUpdate | undefined;
  readonly plugins: AgentConnections;
  readonly probes: AgentConnectionStatus[];
  readonly features: FeatureServices;
  readonly rtk: RtkStatus | undefined;
  readonly terminals: TerminalPort;
  readonly btw: Btw;
  readonly patchSummaries: WeakMap<
    ChangeSet,
    { patch: string; stats: ReturnType<typeof patchStats> }
  >;
  shouldResetTranscript: boolean;
  lastTranscriptRead: TranscriptRead<Session> | undefined;
}

export function snapshotDelta<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  snapshot: Snapshot,
): SnapshotDelta | undefined {
  const delta: SnapshotDelta = {};
  addTaskChanges(context, snapshot, delta);
  addUsageChanges(context, snapshot, delta);
  addFieldChanges(context, snapshot, delta);
  if (!Object.keys(delta).length) return undefined;
  delta.revision = snapshot.revision;
  if ("conversation" in delta) delta.draft = snapshot.draft;
  return delta;
}

function addTaskChanges<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  snapshot: Snapshot,
  delta: SnapshotDelta,
) {
  const { taskList } = context.core;
  const sent = context.sentCollections;
  if (
    sent.tasks?.source === taskList.changes &&
    sent.tasks.version === taskList.changes.version
  )
    return;
  const changedIds =
    sent.tasks?.source === taskList.changes
      ? taskList.changes.since(sent.tasks.version)
      : undefined;
  if (changedIds)
    delta.taskUpdates = Array.from(changedIds, (id) =>
      taskSummary(context, taskList.get(id)!),
    );
  else delta.tasks = snapshot.tasks;
  sent.tasks = { source: taskList.changes, version: taskList.changes.version };
}

function addUsageChanges<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  snapshot: Snapshot,
  delta: SnapshotDelta,
) {
  const { usage, usageChanges } = context.core;
  const sent = context.sentCollections;
  if (
    sent.usage?.source === usageChanges &&
    sent.usage.version === usageChanges.version
  )
    return;
  const changedIds =
    sent.usage?.source === usageChanges
      ? usageChanges.since(sent.usage.version)
      : undefined;
  if (changedIds)
    delta.usageUpdates = Object.fromEntries(
      Array.from(changedIds, (id) => [id, usage.get(id) ?? null]),
    );
  else delta.usage = snapshot.usage;
  sent.usage = { source: usageChanges, version: usageChanges.version };
}

function addFieldChanges<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  snapshot: Snapshot,
  delta: SnapshotDelta,
) {
  const fields: Record<string, unknown> = delta;
  for (const key of Object.keys(snapshot) as (keyof Snapshot)[]) {
    if (
      key === "revision" ||
      key === "draft" ||
      key === "tasks" ||
      key === "usage"
    )
      continue;
    const value = snapshot[key];
    if (key === "nativeAgents") {
      if (snapshot.nativeAgents === context.sentNativeAgents) continue;
      context.sentNativeAgents = snapshot.nativeAgents;
    }
    const previous = context.sentKeys.get(key);
    if (isDeepStrictEqual(value, previous)) continue;
    context.sentKeys.set(key, structuredClone(value));
    fields[key] = value === undefined ? null : value;
  }
}

export function push<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
): void {
  if (context.swapsInProgress) return;
  const changed = context.delta(context.snapshot(false));
  if (changed) context.options.emit("snapshot", changed);
  const delta = context.transcript();
  if (delta.sequence !== undefined)
    context.options.emit("transcript", delta);
  const sessions = sessionsDelta(context, false);
  if (sessions) context.options.emit("sessions", sessions);
  const call = context.voice.rows();
  if (call) context.options.emit("callTranscript", call);
}
