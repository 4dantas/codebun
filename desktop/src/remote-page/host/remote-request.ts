import type { RemoteRequest, RemoteTranscriptCursor } from "../../contracts/remote";
import type { Snapshot } from "../../contracts/protocol";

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

function readSessionToken() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const suppliedToken = fragment.get("token");
  if (suppliedToken) {
    sessionStorage.setItem("codebun.remote", suppliedToken);
    history.replaceState(null, "", location.pathname);
  }
  return sessionStorage.getItem("codebun.remote") ?? "";
}

interface RemoteConnection {
  snapshot: () => Snapshot | undefined;
  revokedError: () => Error | undefined;
  revokeConnection: (error: Error) => void;
  markOffline: () => void;
}

export function createRemoteRequest({ snapshot, revokedError, revokeConnection, markOffline }: RemoteConnection) {
  const token = readSessionToken();
  return async (
    name: RemoteRequest["name"],
    input?: unknown,
    transcriptCursor?: RemoteTranscriptCursor | null,
  ): Promise<unknown> => {
    assertConnected(revokedError());
    const current = snapshot();
    const body: RemoteRequest = {
      name,
      input,
      conversationId: current?.conversation.id,
      rootId: current?.conversation.workspace.activeRootId,
      transcriptCursor,
      acceptsTranscriptAppends: name === "ready" || undefined,
      requestId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join(
        "-",
      ),
    };
    const response = await fetchRemoteResponse(body, token, () => !revokedError()).catch((error) => {
      if (!revokedError()) markOffline();
      throw revokedError() ?? error;
    });
    assertConnected(revokedError());
    if (response.status === 401) return rejectRevokedSession(response, revokeConnection);
    const reply = await response.json().catch((error) => {
      if (name === "ready" && response.ok) return undefined;
      throw error;
    });
    assertConnected(revokedError());
    if (!response.ok)
      throw new Error(reply?.error ?? `HTTP ${response.status}`);
    return reply?.result;
  };
}

async function rejectRevokedSession(response: Response, revoke: (error: Error) => void): Promise<never> {
  revoke(new Error("HTTP 401"));
  const reply = await response.json().catch(() => undefined);
  throw new Error(reply?.error ?? "HTTP 401");
}

function assertConnected(error: Error | undefined) {
  if (error) throw error;
}
