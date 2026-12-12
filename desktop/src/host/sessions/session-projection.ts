import { isDeepStrictEqual } from "node:util";
import type { patchStats } from "../../../../src/application/best-of-n";
import type { ChangedKeys } from "../../../../src/domain/changed-keys";
import { principalTranscriptRowLimit } from "../../../../src/application/coordinator";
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
  SessionSummary,
  SessionsDelta,
  Snapshot,
  SnapshotDelta,
  TranscriptDelta,
} from "../../contracts/protocol";
import { Btw } from "./btw";
import type { HostOptions, TerminalPort } from "../ports/host-ports";
import { activeWork, resolveSessionWorkState, working, type Parked } from "./session-activity";
import { findSessionOwnership } from "./session-ownership";
import { readWorkStartedAt } from "../windows/focus-notifications";
import { Voice } from "../voice/voice";
import { taskSummary } from "./session-snapshot";

interface CollectionVersion {
  source: ChangedKeys;
  version: number;
}
export interface SentCollections {
  tasks?: CollectionVersion;
  usage?: CollectionVersion;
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
  readonly locale: "pt" | "en";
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
  lastTranscriptRead:
    | {
        store: Session["store"];
        conversationId: string;
        writes: number;
        ids: number[];
      }
    | undefined;
}

export function hasExpiredSnoozes(rows: StoredSession[] | undefined, now = new Date()) {
  const nowIso = now.toISOString();
  return rows?.some(({ snoozedUntil }) => snoozedUntil !== undefined && snoozedUntil <= nowIso) ?? false;
}

function storedSessionRows<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
): StoredSession[] {
  const { store, conversation } = context.core;
  const key = `${conversation.workspace.id}:${context.sessionRevision()}:${context.polledForeignRevision}`;
  if (
    context.storedSessions?.store !== store ||
    context.storedSessions.key !== key ||
    hasExpiredSnoozes(context.storedSessions.rows)
  ) {
    const rows = store.sessionRows(conversation.workspace.id);
    const holders = [
      ...new Set(rows.flatMap((row) => (row.holderPid ? [row.holderPid] : []))),
    ];
    context.storedSessions = { key, store, rows, holders };
  }
  return context.storedSessions.rows;
}

export function sessionList<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  workspaceId = context.core.conversation.workspace.id,
): SessionSummary[] {
  const { store, conversation } = context.core;
  const isOpenWorkspace = workspaceId === conversation.workspace.id;
  const roots = new Map(
    isOpenWorkspace
      ? conversation.workspace.folders.map((root) => [root.id, root.name])
      : [],
  );
  const rows = isOpenWorkspace
    ? storedSessionRows(context)
    : store.sessionRows(workspaceId);
  const ownership = findSessionOwnership(store);
  return rows.map((row) => {
    const isCurrent = row.id === conversation.id;
    const parkedCore = context.parked.get(row.id)?.core;
    const localCore = isCurrent ? context.core : parkedCore;
    const foreignCore = localCore ? undefined : ownership?.findLiveSession(row.id);
    const liveCore = localCore ?? foreignCore;
    const isWorking = parkedCore ? working(parkedCore) : !!liveCore && activeWork(liveCore);
    const work = isWorking ? "active" : !liveCore && row.holderPid ? "leased" : "inactive";
    const activity = resolveSessionWorkState(store, row.id, liveCore, work);
    const running = activity === "running" || activity === "waiting";
    const isWaiting = activity === "waiting";
    const finishedRecord = running ? undefined : context.finishedConversations.get(row.id);
    const state = activity === "idle" && finishedRecord ? "finished" : activity;
    const needsYou = row.needsFollowUp && !isCurrent && !running;
    const snoozed = row.snoozed && (state === "idle" || state === "failed") && !needsYou;
    const foreignStart = running && foreignCore ? readWorkStartedAt(foreignCore) : undefined;
    const startedAt = running && localCore
      ? context.workStartedAt(localCore)
      : foreignStart === undefined ? undefined : new Date(foreignStart).toISOString();
    return {
      id: row.id,
      title: row.title,
      folder: row.folder,
      project: row.rootId === undefined ? undefined : roots.get(row.rootId),
      engine: row.engine,
      createdAt: row.createdAt,
      current: isCurrent,
      heldElsewhere:
        !isCurrent &&
        (!!row.holderPid || context.heldElsewhere(row.id, parkedCore)),
      running: running || undefined,
      waiting: isWaiting || undefined,
      state,
      startedAt,
      updatedAt: finishedRecord?.finishedAt ?? startedAt,
      finishedAt: finishedRecord?.finishedAt,
      unseen: finishedRecord?.unseen || undefined,
      starred: row.starred || undefined,
      archived: row.archived || undefined,
      snoozed: snoozed || undefined,
      snoozedUntil: row.snoozedUntil,
      needsYou: needsYou || undefined,
    };
  });
}

export function sessionsDelta<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  reset: boolean,
): SessionsDelta | undefined {
  const core = context.core;
  const workspaceId = core.conversation.workspace.id;
  const fingerprint = sessionListFingerprint(context, workspaceId);
  if (!reset && fingerprint === context.sentSessionsFingerprint)
    return undefined;
  context.sentSessionsFingerprint = fingerprint;
  const summaries = sessionList(context);
  if (reset) context.sentSessionRows.clear();
  const nextSerializedRows = new Map<string, string>();
  const changedRows: SessionSummary[] = [];
  for (const summary of summaries) {
    const serialized = JSON.stringify(summary);
    nextSerializedRows.set(summary.id, serialized);
    if (context.sentSessionRows.get(summary.id) !== serialized)
      changedRows.push(summary);
  }
  const sessionIds = summaries.map((summary) => summary.id);
  const order = `${workspaceId}:${sessionIds.join(",")}`;
  const hasOrderChanged = order !== context.sentSessionOrder;
  reset ||= !context.sentSessionOrder.startsWith(`${workspaceId}:`);
  context.sentSessionRows = nextSerializedRows;
  context.sentSessionOrder = order;
  if (!reset && !hasOrderChanged && !changedRows.length) return undefined;
  return { workspaceId, reset, ids: sessionIds, rows: changedRows };
}

function sessionListFingerprint<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  workspaceId: string,
) {
  const core = context.core;
  return [
    workspaceId,
    core.conversation.id,
    context.sessionRevision(),
    context.polledForeignRevision,
    activeWork(core),
    core.permissions.length > 0,
    ...[...context.parked].map(
      ([id, parked]) => `${id}:${working(parked.core)}:${parked.core.permissions.length > 0}`,
    ),
    ...[...context.finishedConversations].map(
      ([id, finished]) => `${id}:${finished.finishedAt}:${finished.unseen}`,
    ),
  ].join("|");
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
  if (delta.reset || delta.rows.length)
    context.options.emit("transcript", delta);
  const sessions = sessionsDelta(context, false);
  if (sessions) context.options.emit("sessions", sessions);
  const call = context.voice.rows();
  if (call) context.options.emit("callTranscript", call);
}

export function transcript<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
): TranscriptDelta {
  const { store } = context.core;
  const conversationId = context.core.conversation.id;
  const reset = context.shouldResetTranscript;
  context.shouldResetTranscript = false;
  const read =
    context.lastTranscriptRead?.store === store &&
    context.lastTranscriptRead.conversationId === conversationId
      ? context.lastTranscriptRead
      : undefined;
  if (!reset && read?.writes === store.writes)
    return { conversationId, reset, rows: [] };
  const touched = reset || !read ? undefined : store.touchedSince(read.writes);
  let rows: Message[];
  let ids: number[];
  if (read && touched) {
    ids = read.ids;
    const first = ids[0] ?? 0;
    const last = ids.at(-1) ?? 0;
    rows = store.transcriptRows(
      conversationId,
      touched.filter((id) => id >= first),
    );
    for (const { id } of rows) if (id > last) ids.push(id);
    if (ids.length > principalTranscriptRowLimit) {
      ids.splice(0, ids.length - principalTranscriptRowLimit);
      rows = rows.filter((row) => row.id >= ids[0]!);
    }
  } else {
    rows = context.core.messages();
    ids = rows.map((row) => row.id);
  }
  context.lastTranscriptRead = {
    store,
    conversationId,
    writes: store.writes,
    ids,
  };
  return { conversationId, reset, rows, firstVisibleMessageId: ids[0] };
}
