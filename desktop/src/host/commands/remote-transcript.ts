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

function updateTranscript(
  scope: TranscriptScope,
  messages: Message[],
  previous: RemoteTranscript | undefined,
): RemoteTranscript {
  if (!previous ||
      previous.scope.core !== scope.core ||
      previous.scope.conversationId !== scope.conversationId ||
      previous.scope.workspaceId !== scope.workspaceId ||
      previous.scope.rootId !== scope.rootId)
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
  const canResume = request.conversationId === conversationId &&
    request.rootId === scope.rootId &&
    isRemoteTranscriptCursor(suppliedCursor) &&
    suppliedCursor.generation === current.cursor.generation &&
    suppliedCursor.revision <= current.cursor.revision;

  const rows: Message[] = [];
  const appends: TranscriptAppend[] = [];
  if (canResume) {
    const canAppend = request.acceptsTranscriptAppends && previous?.cursor.revision === suppliedCursor.revision;
    for (const { message, revision } of current.rows.values()) {
      if (revision <= suppliedCursor.revision) continue;
      const base = canAppend ? previous?.rows.get(message.id)?.message : undefined;
      const append = readTranscriptAppend(base, message);
      if (append) appends.push(append);
      else rows.push(message);
    }
  }
  return {
    transcriptCursor: current.cursor,
    ...(canResume ? { transcriptBaseRevision: suppliedCursor.revision } : {}),
    transcript: {
      conversationId,
      reset: !canResume,
      firstVisibleMessageId: messages[0]?.id,
      rows: canResume ? rows : messages,
      ...(appends.length ? { appends } : {}),
    },
  };
}
