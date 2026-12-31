import type { AutopilotAction, AutopilotState } from "../domain/autopilot/types";
import type { ComputerScreenshot } from "../domain/computer-control/types";

export interface AutopilotCommandReport {
  exitCode?: number;
  stdout: string;
  stderr: string;
  hasTimedOut: boolean;
  isTruncated: boolean;
}

export type AutopilotOutcome =
  | (ComputerScreenshot & { note?: string; url?: string })
  | AutopilotCommandReport
  | { copiedFiles: number; directory: string; omitted: string[] }
  | { savedAs: string }
  | { released: true };

export interface AutopilotSecretField {
  origin: string;
  selector: string;
  submits: boolean;
}

export interface PreparedAutopilotSecret {
  screenId: string;
  cancelled: AbortSignal;
  execute(secret: string): Promise<{ filled: true }>;
  dispose(): Promise<void>;
}

export interface Autopilot {
  canUse(actorId: string): boolean;
  perform(actorId: string, action: AutopilotAction, screenName?: string): Promise<AutopilotOutcome>;
  prepareSecret(actorId: string, field: AutopilotSecretField, screenName?: string): Promise<PreparedAutopilotSecret>;
  states(): AutopilotState[];
  dispose(): void | Promise<void>;
}
