import { isRemoteTranscriptCursor, type RemoteState, type RemoteTranscriptCursor } from "../../contracts/remote";
import type { Message, Snapshot, TranscriptDelta } from "../../contracts/protocol";

function isSameTranscriptScope(previous: Snapshot | undefined, next: Snapshot) {
  return previous?.conversation.id === next.conversation.id &&
    previous.conversation.workspace.id === next.conversation.workspace.id &&
    previous.conversation.workspace.activeRootId === next.conversation.workspace.activeRootId;
}

export function expandAppends(transcript: TranscriptDelta, previous: Map<number, Message>) {
  if (transcript.appends === undefined) return true;
  if (transcript.reset || !Array.isArray(transcript.appends)) return false;
  const updated = new Set(transcript.rows.map((row) => row.id));
  for (const append of transcript.appends) {
    const base = previous.get(append?.id);
    if (!base || base.conversationId !== transcript.conversationId) return false;
    const isOutdated = base.id < (transcript.firstVisibleMessageId ?? 0) || updated.has(base.id);
    if (isOutdated || typeof append.text !== "string" || !append.text) return false;
    transcript.rows.push({ ...base, text: base.text + append.text });
    updated.add(base.id);
  }
  delete transcript.appends;
  return true;
}

export function rememberAppendableRows(transcript: TranscriptDelta, previous: Map<number, Message>) {
  if (transcript.reset) previous.clear();
  if (transcript.firstVisibleMessageId !== undefined)
    for (const id of previous.keys())
      if (id < transcript.firstVisibleMessageId) previous.delete(id);
  for (const row of transcript.rows) {
    if (row.role === "assistant" || row.role === "reasoning") previous.set(row.id, row);
    else previous.delete(row.id);
  }
}

function hasTranscriptRows(state: RemoteState | undefined): state is RemoteState {
  const nextConversation = state?.snapshot?.conversation;
  const transcript = state?.transcript;
  if (!state || !nextConversation?.workspace || !transcript) return false;
  if (typeof state.snapshot.version !== "string" ||
      typeof state.snapshot.principal?.busy !== "boolean" ||
      typeof nextConversation.id !== "string") return false;
  if (transcript.conversationId !== nextConversation.id ||
      !Array.isArray(transcript.rows) ||
      transcript.rows.some((row) => row?.conversationId !== nextConversation.id))
    return false;

  return true;
}

export function canApplyState(
  state: RemoteState | undefined,
  snapshot: Snapshot | undefined,
  requestedCursor: RemoteTranscriptCursor | null,
) {
  if (!hasTranscriptRows(state)) return false;
  const { transcript } = state;
  const { transcriptCursor, transcriptBaseRevision } = state;
  if (transcript.reset === true)
    return !transcript.appends && transcriptBaseRevision === undefined &&
      (transcriptCursor === undefined || isRemoteTranscriptCursor(transcriptCursor));

  if (transcript.reset !== false || requestedCursor === null || !isRemoteTranscriptCursor(transcriptCursor)) return false;
  if (transcriptCursor.generation !== requestedCursor.generation || transcriptBaseRevision !== requestedCursor.revision) return false;
  const hasChanges = transcript.rows.length > 0 || !!transcript.appends;
  const validRevision = hasChanges ? transcriptCursor.revision > transcriptBaseRevision : transcriptCursor.revision >= transcriptBaseRevision;
  return validRevision && isSameTranscriptScope(snapshot, state.snapshot);
}
