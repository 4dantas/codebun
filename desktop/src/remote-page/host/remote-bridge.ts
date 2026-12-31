import { useSyncExternalStore } from "react";
import type { RemoteState } from "../../contracts/remote";
import { createRemoteState } from "./remote-state";
import { createRemoteRequest } from "./remote-request";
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

export function remoteBridge(): Bridge {
  const localEvents = events();
  const { readState, applyState, snapshot } = createRemoteState(localEvents);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollDelay = activePollMilliseconds;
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

  const request = createRemoteRequest({ snapshot, revokedError: () => revokedError, revokeConnection, markOffline });
  const schedulePoll = (retryDelay = retryInterval()) => {
    clearTimeout(timer);
    if (!isPollingStarted || revokedError) return;
    const delay = Math.max(retryDelay, document.hidden ? hiddenPollMilliseconds : pollDelay);
    timer = setTimeout(() => void refresh().catch(() => undefined), delay);
  };
  const { refresh, refreshAfterCommand, retryInterval } = createPoller({
    readState: () => readState(request),
    applyState(state) {
      pollDelay = applyState(state) ? activePollMilliseconds : idlePollMilliseconds;
    },
    revokedError: () => revokedError,
    schedulePoll,
  });
  const startPolling = () => {
    if (!isPollingStarted && !revokedError) {
      isPollingStarted = true;
      document.addEventListener?.("visibilitychange", refreshOnVisibility);
      document.defaultView?.addEventListener("offline", markOffline);
      document.defaultView?.addEventListener("online", refreshOnVisibility);
      schedulePoll();
    }
  };
  return {
    on: localEvents.on,
    call: createBridgeCall({ request, refresh, refreshAfterCommand, startPolling }),
  };
}


interface PollingConnection {
  readState: () => Promise<RemoteState>;
  applyState: (state: RemoteState) => void;
  revokedError: () => Error | undefined;
  schedulePoll: (retryDelay: number) => void;
}

function createPoller({ readState, applyState, revokedError, schedulePoll }: PollingConnection) {
  let polling: Promise<RemoteState> | undefined;
  let retryDelay = 0;
  const refresh = () =>
    (polling ??= readState()
      .then((state) => {
        if (revokedError()) throw revokedError();
        applyState(state);
        setStatus("online");
        retryDelay = 0;
        return state;
      })
      .catch((error) => {
        if (!revokedError()) setStatus("offline");
        retryDelay = Math.min(maxRetryPollMilliseconds, Math.max(idlePollMilliseconds, retryDelay * 2));
        throw error;
      })
      .finally(() => {
        polling = undefined;
        schedulePoll(retryDelay);
      }));
  const refreshAfterCommand = async () => {
    await polling?.catch(() => undefined);
    return refresh();
  };
  return { refresh, refreshAfterCommand, retryInterval: () => retryDelay };
}

interface RemoteCommands {
  request: ReturnType<typeof createRemoteRequest>;
  refresh: () => Promise<RemoteState>;
  refreshAfterCommand: () => Promise<RemoteState>;
  startPolling: () => void;
}

function createBridgeCall({ request, refresh, refreshAfterCommand, startPolling }: RemoteCommands): Call {
  return (async (name, input) => {
    if (name === "ready") {
      const state = await refresh();
      startPolling();
      return state;
    }
    const result = await request(name, input);
    if (name !== "sessions")
      await refreshAfterCommand().catch(() => undefined);
    return result;
  }) as Call;
}
