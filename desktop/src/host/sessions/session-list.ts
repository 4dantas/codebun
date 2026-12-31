import type { StoredSession } from "../../../../src/ports/persistence";
import type { DesktopSession } from "../ports/session-port";
import type { SessionSummary, SessionsDelta } from "../../contracts/protocol";
import { activeWork, resolveSessionWorkState, working } from "./session-activity";
import { findSessionOwnership } from "./session-ownership";
import { readWorkStartedAt } from "../windows/focus-notifications";
import { type SessionProjectionContext } from "./session-projection";

export function hasExpiredSnoozes(rows: StoredSession[] | undefined, now = new Date()) {
  const nowIso = now.toISOString();
  return rows?.some(({ snoozedUntil }) => snoozedUntil !== undefined && snoozedUntil <= nowIso) ?? false;
}

export function storedSessionRows<Session extends DesktopSession>(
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
  return rows.map((row) => summarizeSession(context, row, { ownership, roots }));
}

interface SessionLookups {
  ownership: ReturnType<typeof findSessionOwnership>;
  roots: Map<string, string>;
}

function locateSession<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  row: StoredSession,
  { ownership }: SessionLookups,
) {
  const isCurrent = row.id === context.core.conversation.id;
  const parkedCore = context.parked.get(row.id)?.core;
  const localCore = isCurrent ? context.core : parkedCore;
  const foreignCore = localCore ? undefined : ownership?.findLiveSession(row.id);
  return { isCurrent, parkedCore, localCore, foreignCore, liveCore: localCore ?? foreignCore };
}

type LocatedSession<Session extends DesktopSession> = ReturnType<typeof locateSession<Session>>;

function readSessionState<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  row: StoredSession,
  { parkedCore, liveCore }: LocatedSession<Session>,
) {
  const isWorking = parkedCore ? working(parkedCore) : !!liveCore && activeWork(liveCore);
  const work = isWorking ? "active" : !liveCore && row.holderPid ? "leased" : "inactive";
  const completion = context.finishedConversations.get(row.id);
  const state = resolveSessionWorkState(context.core.store, row.id, liveCore, { work, hasFinished: !!completion });
  const running = state === "running" || state === "waiting";
  return { state, running, finishedRecord: running ? undefined : completion };
}

function readRunStart<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  { localCore, foreignCore }: LocatedSession<Session>,
) {
  if (localCore) return context.workStartedAt(localCore);
  const foreignStart = foreignCore ? readWorkStartedAt(foreignCore) : undefined;
  return foreignStart === undefined ? undefined : new Date(foreignStart).toISOString();
}

function summarizeSession<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  row: StoredSession,
  lookups: SessionLookups,
): SessionSummary {
  const located = locateSession(context, row, lookups);
  const { isCurrent, parkedCore } = located;
  const { state, running, finishedRecord } = readSessionState(context, row, located);
  const needsYou = row.needsFollowUp && !isCurrent && !running;
  const snoozed = row.snoozed && (state === "idle" || state === "failed") && !needsYou;
  const startedAt = running ? readRunStart(context, located) : undefined;
  return {
    id: row.id,
    title: row.title,
    folder: row.folder,
    project: row.rootId === undefined ? undefined : lookups.roots.get(row.rootId),
    engine: row.engine,
    createdAt: row.createdAt,
    current: isCurrent,
    heldElsewhere:
      !isCurrent &&
      (!!row.holderPid || context.heldElsewhere(row.id, parkedCore)),
    running: running || undefined,
    waiting: state === "waiting" || undefined,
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

export function sessionListFingerprint<Session extends DesktopSession>(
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
