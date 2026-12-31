import type { RemoteState, RemoteTranscriptCursor } from "../../contracts/remote";
import type { Message, Snapshot, SnapshotDelta } from "../../contracts/protocol";
import type { events } from "./bridge";
import type { createRemoteRequest } from "./remote-request";
import { canApplyState, expandAppends, rememberAppendableRows } from "./transcript-state";

export function createRemoteState(localEvents: ReturnType<typeof events>) {
  let snapshot: Snapshot | undefined;
  let cursor: RemoteTranscriptCursor | null = null;
  let legacyTranscript: string | undefined;
  const appendable = new Map<number, Message>();
  const readState = async (request: ReturnType<typeof createRemoteRequest>): Promise<RemoteState> => {
    const requestedCursor = cursor;
    const state = (await request("ready", undefined, requestedCursor)) as RemoteState;
    if (canApplyState(state, snapshot, requestedCursor) && expandAppends(state.transcript, appendable)) return state;

    cursor = null;
    if (requestedCursor) {
      const reset = (await request("ready", undefined, null)) as RemoteState;
      if (canApplyState(reset, snapshot, null)) return reset;
    }
    throw new Error("Invalid remote state");
  };

  const applyState = (state: RemoteState) => {
    const snapshotChanges = changedSnapshotFields(snapshot, state.snapshot);
    snapshot = state.snapshot;
    const snapshotChanged = Object.keys(snapshotChanges).length > 0;
    if (snapshotChanged)
      localEvents.emit("snapshot", snapshotChanges as SnapshotDelta);

    const { transcript, transcriptCursor } = state;
    const nextLegacyTranscript = transcriptCursor ? undefined : JSON.stringify(transcript);
    const transcriptChanged = transcriptCursor
      ? transcript.reset || transcriptCursor.revision !== cursor?.revision
      : nextLegacyTranscript !== legacyTranscript;
    cursor = transcriptCursor ?? null;
    legacyTranscript = nextLegacyTranscript;
    if (transcriptChanged) {
      rememberAppendableRows(transcript, appendable);
      localEvents.emit("transcript", state.transcript);
    }
    return snapshotChanged || transcriptChanged || snapshot.principal.busy || snapshot.switching;
  };

  return { readState, applyState, snapshot: () => snapshot };
}

function changedSnapshotFields(snapshot: Snapshot | undefined, next: Snapshot) {
  const snapshotChanges: Record<string, unknown> = {};
  for (const key of new Set([
    ...Object.keys(snapshot ?? {}),
    ...Object.keys(next),
  ])) {
    const field = next[key as keyof Snapshot];
    if (
      JSON.stringify(field) !==
      JSON.stringify(snapshot?.[key as keyof Snapshot])
    )
      snapshotChanges[key] = field ?? null;
  }
  return snapshotChanges;
}
