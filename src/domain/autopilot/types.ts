import type { ComputerControlState, ComputerInput, ForeseenInput } from "../computer-control/types";

export const autopilotFeatureId = "autopilot";

export const AUTOPILOT_SCREEN = { width: 1280, height: 800 } as const;

export const autopilotMemoryLimits = [2048, 3072, 4096] as const;
export type AutopilotMemoryLimit = (typeof autopilotMemoryLimits)[number];

export const autopilotIdleMinutes = [2, 5, 15] as const;
export type AutopilotIdleMinutes = (typeof autopilotIdleMinutes)[number];

export interface AutopilotSettings {
  memoryLimitMiB: AutopilotMemoryLimit;
  idleMinutes: AutopilotIdleMinutes;
  allowsInternet: boolean;
  keepsLogins: boolean;
}

export const MAX_SCREEN_NAME_LENGTH = 40;

export type AutopilotAction =
  | (ComputerInput & { next?: ForeseenInput[] })
  | { type: "screenshot"; purpose: string }
  | { type: "open"; purpose: string; url: string }
  | { type: "run"; purpose: string; command: string; background: boolean; timeoutSeconds: number }
  | { type: "copyProject"; purpose: string }
  | { type: "saveFile"; purpose: string; path: string }
  | { type: "askPerson"; purpose: string }
  | { type: "wait"; seconds: number }
  | { type: "release" };

export type AutopilotActivity =
  | NonNullable<ComputerControlState["activity"]>
  | "open"
  | "run"
  | "copyProject"
  | "saveFile"
  | "askPerson"
  | "secret";

export type AutopilotWait = "permission" | "handover" | "secret";

export interface AutopilotState {
  id: string;
  conversationId: string;
  actorId: string;
  screenName?: string;
  phase: "starting" | "active" | "paused" | "asking" | "idle";
  controlledBy: "agent" | "person";
  agent: string;
  engine: ComputerControlState["engine"];
  avatarSeed: string;
  purpose: string;
  waitsFor?: AutopilotWait;
  handoverRequest?: string;
  activity?: AutopilotActivity;
  activityDetail?: string;
  startedAt: number;
  stopsAt?: number;
  memoryLimitMiB: number;
  automaticPermissions?: ComputerControlState["automaticPermissions"];
  permission?: ComputerControlState["permission"];
}
