import { presentMessage } from "./message-mentions";
import { isDeepStrictEqual } from "node:util";
import { principalTranscriptRowLimit } from "../../../../src/application/coordinator";
import type { DesktopSession } from "../ports/session-port";
import type { Message, TranscriptAppend, TranscriptDelta } from "../../contracts/protocol";
import { type TranscriptRead, type SessionProjectionContext } from "./session-projection";

export function transcript<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
): TranscriptDelta {
  const { store } = context.core;
  const conversationId = context.core.conversation.id;
  const previous = context.lastTranscriptRead;
  if (!context.shouldResetTranscript && previous?.store === store &&
      previous.conversationId === conversationId) {
    const touchedIds = store.writes === previous.writes ? [] : store.touchedSince(previous.writes);
    if (touchedIds) {
      const delta = readTranscriptChanges(previous, touchedIds);
      if (delta) return delta;
    }
  }

  const limit = previous?.store === store && previous.conversationId === conversationId
    ? previous.limit
    : principalTranscriptRowLimit;
  const newest = context.core.messages(limit + 1).map(presentMessage);
  const hasEarlier = newest.length > limit;
  const rows = hasEarlier ? newest.slice(1) : newest;
  const ids = rows.map((row) => row.id);
  const sequence = (previous?.sequence ?? 0) + 1;
  context.shouldResetTranscript = false;
  context.lastTranscriptRead = {
    store,
    conversationId,
    writes: store.writes,
    ids,
    appendableRows: new Map(rows.filter(canAppendToRow).map((row) => [row.id, row])),
    sequence,
    limit,
  };
  return { conversationId, reset: true, rows, firstVisibleMessageId: ids[0], sequence, hasEarlier };
}

export function loadEarlierMessages<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
): void {
  if (!context.lastTranscriptRead) return;
  context.lastTranscriptRead.limit += principalTranscriptRowLimit;
  context.shouldResetTranscript = true;
}

export function readTranscriptChanges<Session extends DesktopSession>(
  read: TranscriptRead<Session>,
  touchedIds: number[],
): TranscriptDelta | undefined {
  const { store, conversationId, ids } = read;
  const delta: TranscriptDelta = { conversationId, reset: false, rows: [] };
  if (!touchedIds.length) return delta;
  const firstId = ids[0] ?? 0;
  const lastId = ids.at(-1) ?? 0;
  const touchedVisibleIds = touchedIds.filter((id) => id >= firstId);
  const rows = store.transcriptRows(conversationId, touchedVisibleIds).map(presentMessage);
  const foundIds = new Set(rows.map((row) => row.id));
  if (touchedVisibleIds.some((id) => !foundIds.has(id) && ids.includes(id))) return;

  for (const { id } of rows) if (id > lastId) ids.push(id);
  if (dropExpiredRows(read)) delta.hasEarlier = true;
  delta.firstVisibleMessageId = ids[0];
  appendTouchedRows(read, rows, delta);
  read.writes = store.writes;
  if (delta.rows.length || delta.appends?.length) delta.sequence = ++read.sequence;
  return delta;
}

function dropExpiredRows<Session extends DesktopSession>({ ids, appendableRows, limit }: TranscriptRead<Session>) {
  const expiredIds = ids.splice(0, Math.max(0, ids.length - limit));
  for (const id of expiredIds) appendableRows.delete(id);
  return expiredIds.length > 0;
}

function appendTouchedRows<Session extends DesktopSession>(
  { appendableRows }: TranscriptRead<Session>,
  rows: Message[],
  delta: TranscriptDelta,
) {
  for (const row of rows) {
    if (delta.firstVisibleMessageId !== undefined && row.id < delta.firstVisibleMessageId) continue;
    const previous = appendableRows.get(row.id);
    if (canAppendToRow(row)) appendableRows.set(row.id, row);
    else appendableRows.delete(row.id);
    const append = readTranscriptAppend(previous, row);
    if (append) (delta.appends ??= []).push(append);
    else if (!previous || !isDeepStrictEqual(previous, row)) delta.rows.push(row);
  }
}

export function canAppendToRow(row: Message): boolean {
  return row.role === "assistant" || row.role === "reasoning";
}

function isTextExtension(previous: Message, row: Message) {
  return row.text.length > previous.text.length && row.text.startsWith(previous.text) &&
    isDeepStrictEqual({ ...row, text: previous.text }, previous);
}

export function readTranscriptAppend(previous: Message | undefined, row: Message): TranscriptAppend | undefined {
  if (!previous || !canAppendToRow(row) || !isTextExtension(previous, row)) return;
  return { id: row.id, text: row.text.slice(previous.text.length) };
}
