import type { Commands, Snapshot, SnoozeDuration, TranscriptDelta } from "./protocol";

export interface RemoteAddress {
  name: string;
  address: string;
}
export interface RemoteStatus {
  enabled: boolean;
  addresses: RemoteAddress[];
  address?: string;
  url?: string;
  qr?: string;
}
export const remoteCommands = [
  "ready",
  "configure",
  "sessions",
  "submit",
  "steer",
  "queueSendNow",
  "stopSessionWork",
  "sessionOpen",
  "sessionNew",
  "rootSelect",
  "workspaceOpen",
  "taskStop",
  "answerPermission",
  "usageRefresh",
  "goalAction",
  "planDecision",
  "queueResume",
  "queueRemove",
  "sessionRename",
  "setSessionStarred",
  "sessionArchive",
  "sessionSnooze",
] as const satisfies readonly (keyof Commands)[];
export const maxRemoteTextLength = 16000;
export const maxRemoteSessionTitleLength = 60;
export const remoteSnoozeDurations = ["hour", "tomorrow", "week"] as const satisfies readonly SnoozeDuration[];
export type RemoteCommand = (typeof remoteCommands)[number];
export type RemoteCommandInput<K extends RemoteCommand> = K extends "submit"
  ? [input: { text: string }]
  : K extends "steer" | "queueSendNow"
    ? [input: Parameters<Commands[K]>[0] & { startedAt: number }]
    : K extends "planDecision"
      ? [input: Pick<Parameters<Commands[K]>[0], "proposalId" | "mode">]
      : Parameters<Commands[K]>;
export interface RemoteTranscriptCursor {
  generation: string;
  revision: number;
}

export function isRemoteTranscriptCursor(cursor: unknown): cursor is RemoteTranscriptCursor {
  if (!cursor || typeof cursor !== "object") return false;
  const { generation, revision } = cursor as Partial<RemoteTranscriptCursor>;
  const isGenerationValid = typeof generation === "string" && /^[a-f0-9-]{36}$/.test(generation);
  return isGenerationValid && typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 0;
}

export interface RemoteRequest {
  name: RemoteCommand;
  input?: unknown;
  conversationId?: string;
  rootId?: string;
  requestId?: string;
  transcriptCursor?: RemoteTranscriptCursor | null;
  acceptsTranscriptAppends?: boolean;
}
export interface RemoteState {
  snapshot: Snapshot;
  transcript: TranscriptDelta;
  transcriptCursor?: RemoteTranscriptCursor;
  transcriptBaseRevision?: number;
}
