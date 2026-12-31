import { useSyncExternalStore } from "react";
import type {
  Message,
  Snapshot,
  SnapshotDelta,
  TranscriptDelta,
} from "../../contracts/protocol";
import { connect, type Bridge, type Call } from "./bridge";
import { mergeSnapshot } from "./snapshot-delta";
import { readAgents } from "../design/agents";
import { followHostAppearance } from "../design/appearance";
import { i18n } from "../i18n";
import { setCoreLocale } from "../../../../src/i18n/core";
import { localeTag } from "../../../../src/presentation/format";

let bridge: Bridge;
let snapshot: Snapshot;
let rows: Message[] = [];
const snapshotListeners = new Set<() => void>();
const transcriptListeners = new Set<() => void>();

function applySnapshot(next: SnapshotDelta, replace = false) {
  if (!snapshot && !next.version) return;
  const previousConversation = snapshot?.conversation;
  snapshot = mergeSnapshot(replace ? undefined : snapshot, next);
  const conversation = snapshot.conversation;
  if (previousConversation &&
      (previousConversation.id !== conversation?.id ||
        previousConversation.workspace?.id !== conversation?.workspace?.id)) {
    rows = [];
    for (const listener of transcriptListeners) listener();
  }
  i18n.setLocale(snapshot.locale);
  setCoreLocale(snapshot.locale);
  const language = localeTag(snapshot.locale);
  if (document.documentElement.lang !== language)
    document.documentElement.lang = language;
  followHostAppearance(snapshot);
  if (next.plugins || replace) readAgents(snapshot.plugins);
  for (const listener of snapshotListeners) listener();
}

function lowerBound(sortedRows: readonly Message[], id: number) {
  let low = 0;
  let high = sortedRows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sortedRows[middle]!.id < id) low = middle + 1;
    else high = middle;
  }
  return low;
}

function isSameMessage(previous: Message | undefined, next: Message) {
  if (previous?.id !== next.id || previous.text !== next.text || previous.conversationId !== next.conversationId) return false;
  const sameActor = previous.actorId === next.actorId && previous.role === next.role && previous.engine === next.engine;
  return sameActor && previous.recordedAt === next.recordedAt &&
    JSON.stringify(previous.sender) === JSON.stringify(next.sender);
}

export function mergeTranscript(
  heldRows: readonly Message[],
  delta: TranscriptDelta,
): Message[] {
  const firstVisibleMessageId = delta.firstVisibleMessageId ?? Number.MIN_SAFE_INTEGER;
  const droppedCount = lowerBound(heldRows, firstVisibleMessageId);
  let next = delta.reset
    ? []
    : droppedCount
      ? heldRows.slice(droppedCount)
      : undefined;
  for (const row of delta.rows) {
    if (row.id < firstVisibleMessageId) continue;
    const current = next ?? heldRows;
    const position = lowerBound(current, row.id);
    if (isSameMessage(current[position], row)) continue;
    next ??= heldRows.slice();
    if (next[position]?.id === row.id) next[position] = row;
    else next.splice(position, 0, row);
  }
  return next ?? (heldRows as Message[]);
}

function applyTranscript(delta: TranscriptDelta) {
  if (
    snapshot?.conversation &&
    delta.conversationId !== snapshot.conversation.id
  )
    return;
  const next = mergeTranscript(rows, delta);
  if (next === rows) return;
  rows = next;
  for (const listener of transcriptListeners) listener();
}

export async function boot(openBridge: () => Promise<Bridge> = connect) {
  const connected = await openBridge();
  if (bridge !== connected) {
    bridge = connected;
    bridge.on("snapshot", applySnapshot);
    bridge.on("transcript", applyTranscript);
  }
  const initial = await bridge.call("ready");
  applySnapshot(initial.snapshot, true);
  applyTranscript(initial.transcript);
}

const subscribeSnapshot = (listener: () => void) => {
  snapshotListeners.add(listener);
  return () => snapshotListeners.delete(listener);
};
const subscribeTranscript = (listener: () => void) => {
  transcriptListeners.add(listener);
  return () => transcriptListeners.delete(listener);
};

export function useSnapshot(): Snapshot;
export function useSnapshot<T>(select: (snapshot: Snapshot) => T): T;
export function useSnapshot<T>(select?: (snapshot: Snapshot) => T) {
  const read = () =>
    snapshot ? (select ? select(snapshot) : snapshot) : undefined;
  return useSyncExternalStore(subscribeSnapshot, read, read);
}

const readRows = () => rows;
export const useTranscript = () =>
  useSyncExternalStore(subscribeTranscript, readRows, readRows);
export const call: Call = (name, ...input) => bridge.call(name, ...input);
export const currentSnapshot = () => snapshot;
