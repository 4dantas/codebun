import { useSyncExternalStore } from "react";
import {
  isRemoteTranscriptCursor,
  type RemoteRequest,
  type RemoteState,
  type RemoteTranscriptCursor,
} from "../../contracts/remote";
import type { Message, Snapshot, SnapshotDelta, TranscriptDelta } from "../../contracts/protocol";
import { events, type Bridge, type Call } from "./bridge";

type Connection = "connecting" | "online" | "offline" | "revoked";
let status: Connection = "connecting";
const listeners = new Set<() => void>();
const setStatus = (next: Connection) => {
  if (next === status) return;
  status = next;
  for (const listener of listeners) listener();
};
const subscribeToConnection = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readConnection = () => status;
export const useRemoteConnection = () =>
  useSyncExternalStore(subscribeToConnection, readConnection, readConnection);

const activePollMilliseconds = 1500;
const idlePollMilliseconds = 4000;
const hiddenPollMilliseconds = 10_000;
const maxRetryPollMilliseconds = 30_000;
const requestTimeoutMilliseconds = 20_000;

async function fetchRemoteResponse(
  body: RemoteRequest,
  token: string,
  canRetry: () => boolean,
) {
  const sendRequest = () => fetch("/api/remote", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeoutMilliseconds),
  });
  try {
    return await sendRequest();
  } catch (error) {
    if (!canRetry()) throw error;
    return sendRequest();
  }
}

function isSameTranscriptScope(previous: Snapshot | undefined, next: Snapshot) {
  return previous?.conversation.id === next.conversation.id &&
    previous.conversation.workspace.id === next.conversation.workspace.id &&
    previous.conversation.workspace.activeRootId === next.conversation.workspace.activeRootId;
}

function expandAppends(transcript: TranscriptDelta, previous: Map<number, Message>) {
  if (transcript.appends === undefined) return true;
  if (transcript.reset || !Array.isArray(transcript.appends)) return false;
  const updated = new Set(transcript.rows.map((row) => row.id));
  for (const append of transcript.appends) {
    const base = previous.get(append?.id);
    if (!base || base.conversationId !== transcript.conversationId ||
        base.id < (transcript.firstVisibleMessageId ?? 0) || updated.has(base.id) ||
        typeof append.text !== "string" || !append.text) return false;
    transcript.rows.push({ ...base, text: base.text + append.text });
    updated.add(base.id);
  }
  delete transcript.appends;
  return true;
}

function rememberAppendableRows(transcript: TranscriptDelta, previous: Map<number, Message>) {
  if (transcript.reset) previous.clear();
  if (transcript.firstVisibleMessageId !== undefined)
    for (const id of previous.keys())
      if (id < transcript.firstVisibleMessageId) previous.delete(id);
  for (const row of transcript.rows) {
    if (row.role === "assistant" || row.role === "reasoning") previous.set(row.id, row);
    else previous.delete(row.id);
  }
}

function canApplyState(
  state: RemoteState | undefined,
  snapshot: Snapshot | undefined,
  requestedCursor: RemoteTranscriptCursor | null,
) {
  const nextConversation = state?.snapshot?.conversation;
  const transcript = state?.transcript;
  if (!state || !nextConversation?.workspace || !transcript ||
      typeof state.snapshot.version !== "string" ||
      typeof state.snapshot.principal?.busy !== "boolean" ||
      typeof nextConversation.id !== "string" ||
      transcript.conversationId !== nextConversation.id ||
      !Array.isArray(transcript.rows) ||
      transcript.rows.some((row) => row?.conversationId !== nextConversation.id))
    return false;

  const { transcriptCursor, transcriptBaseRevision } = state;
  if (transcript.reset === true)
    return !transcript.appends && transcriptBaseRevision === undefined &&
      (transcriptCursor === undefined || isRemoteTranscriptCursor(transcriptCursor));

  return transcript.reset === false &&
    requestedCursor !== null &&
    isRemoteTranscriptCursor(transcriptCursor) &&
    transcriptCursor.generation === requestedCursor.generation &&
    transcriptBaseRevision === requestedCursor.revision &&
    transcriptCursor.revision >= transcriptBaseRevision &&
    (transcriptCursor.revision > transcriptBaseRevision || (!transcript.rows.length && !transcript.appends)) &&
    isSameTranscriptScope(snapshot, state.snapshot);
}

export function remoteBridge(): Bridge {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const suppliedToken = fragment.get("token");
  if (suppliedToken) {
    sessionStorage.setItem("codebun.remote", suppliedToken);
    history.replaceState(null, "", location.pathname);
  }
  const token = sessionStorage.getItem("codebun.remote") ?? "";
  const localEvents = events();
  let snapshot: Snapshot | undefined;
  let cursor: RemoteTranscriptCursor | null = null;
  let legacyTranscript: string | undefined;
  const appendable = new Map<number, Message>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling: Promise<RemoteState> | undefined;
  let pollDelay = activePollMilliseconds;
  let retryDelay = 0;
  let isPollingStarted = false;
  let revokedError: Error | undefined;

  const refreshOnVisibility = () => {
    if (document.hidden) schedulePoll();
    else void refresh().catch(() => undefined);
  };
  const markOffline = () => setStatus("offline");
  const revokeConnection = (error: Error) => {
    revokedError = error;
    clearTimeout(timer);
    document.removeEventListener?.("visibilitychange", refreshOnVisibility);
    document.defaultView?.removeEventListener("offline", markOffline);
    document.defaultView?.removeEventListener("online", refreshOnVisibility);
    setStatus("revoked");
  };

  const request = async (
    name: RemoteRequest["name"],
    input?: unknown,
    transcriptCursor?: RemoteTranscriptCursor | null,
  ): Promise<unknown> => {
    if (revokedError) throw revokedError;
    const body: RemoteRequest = {
      name,
      input,
      conversationId: snapshot?.conversation.id,
      rootId: snapshot?.conversation.workspace.activeRootId,
      transcriptCursor,
      acceptsTranscriptAppends: name === "ready" || undefined,
      requestId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join(
        "-",
      ),
    };
    const response = await fetchRemoteResponse(body, token, () => !revokedError).catch((error) => {
      if (!revokedError) setStatus("offline");
      throw revokedError ?? error;
    });
    if (revokedError) throw revokedError;
    if (response.status === 401) {
      revokeConnection(new Error("HTTP 401"));
      const reply = await response.json().catch(() => undefined);
      throw new Error(reply?.error ?? "HTTP 401");
    }
    const reply = await response.json().catch((error) => {
      if (name === "ready" && response.ok) return undefined;
      throw error;
    });
    if (revokedError) throw revokedError;
    if (!response.ok)
      throw new Error(reply?.error ?? `HTTP ${response.status}`);
    return reply?.result;
  };
  const readState = async (): Promise<RemoteState> => {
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
    const snapshotChanges: Record<string, unknown> = {};
    for (const key of new Set([
      ...Object.keys(snapshot ?? {}),
      ...Object.keys(state.snapshot),
    ])) {
      const field = state.snapshot[key as keyof Snapshot];
      if (
        JSON.stringify(field) !==
        JSON.stringify(snapshot?.[key as keyof Snapshot])
      )
        snapshotChanges[key] = field ?? null;
    }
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
    pollDelay = snapshotChanged || transcriptChanged || snapshot.principal.busy || snapshot.switching
      ? activePollMilliseconds : idlePollMilliseconds;
  };

  const schedulePoll = () => {
    clearTimeout(timer);
    if (!isPollingStarted || revokedError) return;
    const delay = Math.max(retryDelay, document.hidden ? hiddenPollMilliseconds : pollDelay);
    timer = setTimeout(() => void refresh().catch(() => undefined), delay);
  };
  const refresh = () =>
    (polling ??= readState()
      .then((state) => {
        if (revokedError) throw revokedError;
        applyState(state);
        setStatus("online");
        retryDelay = 0;
        return state;
      })
      .catch((error) => {
        if (!revokedError) setStatus("offline");
        retryDelay = Math.min(maxRetryPollMilliseconds, Math.max(idlePollMilliseconds, retryDelay * 2));
        throw error;
      })
      .finally(() => {
        polling = undefined;
        schedulePoll();
      }));
  const refreshAfterCommand = async () => {
    await polling?.catch(() => undefined);
    return refresh();
  };
  return {
    on: localEvents.on,
    call: (async (name, input) => {
      if (name === "ready") {
        const state = await refresh();
        if (!isPollingStarted && !revokedError) {
          isPollingStarted = true;
          document.addEventListener?.("visibilitychange", refreshOnVisibility);
          document.defaultView?.addEventListener("offline", markOffline);
          document.defaultView?.addEventListener("online", refreshOnVisibility);
          schedulePoll();
        }
        return state;
      }
      const result = await request(name, input);
      if (name !== "sessions")
        await refreshAfterCommand().catch(() => undefined);
      return result;
    }) as Call,
  };
}
