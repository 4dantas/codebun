import { useSyncExternalStore } from "react";
import type { RemoteRequest, RemoteState } from "../../contracts/remote";
import type { Snapshot, SnapshotDelta } from "../../contracts/protocol";
import { events, type Bridge, type Call } from "./bridge";

type Connection = "connecting" | "online" | "offline" | "revoked";
let status: Connection = "connecting";
const listeners = new Set<() => void>();
const setStatus = (next: Connection) => {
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
  let transcript = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling: Promise<RemoteState> | undefined;
  const request = async (
    name: RemoteRequest["name"],
    input?: unknown,
  ): Promise<any> => {
    const body: RemoteRequest = {
      name,
      input,
      conversationId: snapshot?.conversation.id,
      rootId: snapshot?.conversation.workspace.activeRootId,
      requestId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join(
        "-",
      ),
    };
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        response = await fetch("/api/remote", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        break;
      } catch (error) {
        if (attempt) {
          setStatus("offline");
          throw error;
        }
      }
    }
    if (response!.status === 401) {
      setStatus("revoked");
      clearTimeout(timer);
    }
    const reply = await response!.json();
    if (!response!.ok)
      throw new Error(reply.error ?? `HTTP ${response!.status}`);
    setStatus("online");
    return reply.result;
  };
  const fetchState = async (): Promise<RemoteState> => {
    const state = (await request("ready")) as RemoteState;
    const delta: Record<string, unknown> = {};
    for (const key of new Set([
      ...Object.keys(snapshot ?? {}),
      ...Object.keys(state.snapshot),
    ])) {
      const value = state.snapshot[key as keyof Snapshot];
      if (
        JSON.stringify(value) !==
        JSON.stringify(snapshot?.[key as keyof Snapshot])
      )
        delta[key] = value ?? null;
    }
    snapshot = state.snapshot;
    if (Object.keys(delta).length)
      localEvents.emit("snapshot", delta as SnapshotDelta);
    const nextTranscript = JSON.stringify(state.transcript);
    if (nextTranscript !== transcript) {
      transcript = nextTranscript;
      localEvents.emit("transcript", state.transcript);
    }
    return state;
  };
  const refresh = () =>
    (polling ??= fetchState().finally(() => {
      polling = undefined;
    }));
  const refreshAfterCommand = async () => {
    await polling?.catch(() => undefined);
    return refresh();
  };
  const poll = async () => {
    try {
      await refresh();
    } catch {
      if (status !== "revoked") setStatus("offline");
    }
    if (status !== "revoked")
      timer = setTimeout(poll, document.hidden ? 5000 : 1500);
  };
  let started = false;
  return {
    on: localEvents.on,
    call: (async (name, input) => {
      if (name === "ready") {
        const state = await refresh();
        if (!started) {
          started = true;
          timer = setTimeout(poll, 1500);
        }
        return state;
      }
      const result = await request(name, input);
      if (name !== "sessions" && name !== "taskDetail")
        await refreshAfterCommand().catch(() => {
          if (status !== "revoked") setStatus("offline");
        });
      return result;
    }) as Call,
  };
}
