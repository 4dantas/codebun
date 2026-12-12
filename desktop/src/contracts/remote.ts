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
  "models",
  "sessions",
  "submit",
  "stopSessionWork",
  "sessionOpen",
  "sessionNew",
  "rootSelect",
  "workspaceOpen",
  "taskDetail",
  "taskStop",
  "taskMessage",
  "answerPermission",
  "usageRefresh",
  "goalAction",
  "queueResume",
  "queueRemove",
  "sessionRename",
  "setSessionStarred",
  "sessionArchive",
  "sessionSnooze",
] as const satisfies readonly (keyof Commands)[];
export const maxRemoteSessionTitleLength = 60;
export const remoteSnoozeDurations = ["hour", "tomorrow", "week"] as const satisfies readonly SnoozeDuration[];
export type RemoteCommand = (typeof remoteCommands)[number];
export type RemoteCommandInput<K extends RemoteCommand> = K extends "submit"
  ? [input: { text: string }]
  : Parameters<Commands[K]>;
export interface RemoteRequest {
  name: RemoteCommand;
  input?: unknown;
  conversationId?: string;
  rootId?: string;
  requestId?: string;
}
export interface RemoteState {
  snapshot: Snapshot;
  transcript: TranscriptDelta;
}
