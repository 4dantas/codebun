import { presentRemoteMessage } from "../sessions/message-mentions";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Message, TranscriptAppend } from "../../contracts/protocol";
import { readTranscriptAppend } from "../sessions/session-projection";
import {
  isRemoteTranscriptCursor,
  type RemoteRequest,
  type RemoteState,
  type RemoteTranscriptCursor,
} from "../../contracts/remote";
import type { DesktopSession } from "../ports/session-port";
import type { RemoteDispatchContext } from "./remote-dispatch";

type TranscriptScope = {
  core: DesktopSession;
  conversationId: string;
  workspaceId: string;
  rootId: string;
};

type RemoteTranscript = {
  scope: TranscriptScope;
  cursor: RemoteTranscriptCursor;
  rows: Map<number, { message: Message; revision: number }>;
};

const transcripts = new WeakMap<RemoteDispatchContext, RemoteTranscript>();

function resetTranscript(scope: TranscriptScope, messages: Message[]): RemoteTranscript {
  const revision = 0;
  return {
    scope,
    cursor: { generation: randomUUID(), revision },
    rows: new Map(messages.map((message) => [message.id, { message, revision }])),
  };
}

function isSameScope(first: TranscriptScope, second: TranscriptScope) {
  return (
    first.core === second.core &&
    first.conversationId === second.conversationId &&
    first.workspaceId === second.workspaceId &&
    first.rootId === second.rootId
  );
}

function updateTranscript(
  scope: TranscriptScope,
  messages: Message[],
  previous: RemoteTranscript | undefined,
): RemoteTranscript {
  if (!previous || !isSameScope(previous.scope, scope))
    return resetTranscript(scope, messages);

  const revision = previous.cursor.revision + 1;
  let hasChanges = messages.length !== previous.rows.size;
  const rows = new Map(messages.map((message) => {
    const held = previous.rows.get(message.id);
    if (held && isDeepStrictEqual(held.message, message)) return [message.id, held];
    hasChanges = true;
    return [message.id, { message, revision }];
  }));
  const firstVisibleId = messages[0]?.id ?? Number.MIN_SAFE_INTEGER;
  for (const id of previous.rows.keys()) {
    if (id < firstVisibleId) hasChanges = true;
    else if (!rows.has(id)) return resetTranscript(scope, messages);
  }
  return hasChanges ? { scope, cursor: { ...previous.cursor, revision }, rows } : previous;
}

export function readRemoteTranscript(
  context: RemoteDispatchContext,
  core: DesktopSession,
  request: RemoteRequest,
): Omit<RemoteState, "snapshot"> {
  const { id: conversationId, workspace } = core.conversation;
  const messages = core.messages().map(presentRemoteMessage);
  const suppliedCursor = request.transcriptCursor;
  if (suppliedCursor === undefined)
    return { transcript: { conversationId, reset: true, rows: messages } };

  const scope = { core, conversationId, workspaceId: workspace.id, rootId: workspace.activeRootId };
  const previous = transcripts.get(context);
  const current = updateTranscript(scope, messages, previous);
  transcripts.set(context, current);
  const canResume = isResumableCursor(request, current);

  const { rows, appends } = canResume
    ? changesSince(current, previous, request)
    : { rows: [], appends: [] };
  return {
    transcriptCursor: current.cursor,
    ...(canResume ? { transcriptBaseRevision: (suppliedCursor as RemoteTranscriptCursor).revision } : {}),
    transcript: {
      conversationId,
      reset: !canResume,
      firstVisibleMessageId: messages[0]?.id,
      rows: canResume ? rows : messages,
      ...(appends.length ? { appends } : {}),
    },
  };
}

function isResumableCursor(request: RemoteRequest, current: RemoteTranscript) {
  const cursor = request.transcriptCursor;
  const isSameView =
    request.conversationId === current.scope.conversationId &&
    request.rootId === current.scope.rootId;
  return (
    isSameView &&
    isRemoteTranscriptCursor(cursor) &&
    cursor.generation === current.cursor.generation &&
    cursor.revision <= current.cursor.revision
  );
}

function changesSince(
  current: RemoteTranscript,
  previous: RemoteTranscript | undefined,
  request: RemoteRequest,
) {
  const since = (request.transcriptCursor as RemoteTranscriptCursor).revision;
  const canAppend = request.acceptsTranscriptAppends && previous?.cursor.revision === since;
  const rows: Message[] = [];
  const appends: TranscriptAppend[] = [];
  for (const { message, revision } of current.rows.values()) {
    if (revision <= since) continue;
    const base = canAppend ? previous?.rows.get(message.id)?.message : undefined;
    const append = readTranscriptAppend(base, message);
    if (append) appends.push(append);
    else rows.push(message);
  }
  return { rows, appends };
}
