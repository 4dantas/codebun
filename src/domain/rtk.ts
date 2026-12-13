import type { BrowserErrorCode, BrowserStatus } from "./managed-tools";
import type { EngineId } from "./types";

export type RtkInstallErrorCode = BrowserErrorCode | "archive";

export interface RtkStatus {
  available: boolean;
  state?: BrowserStatus["state"];
  progress?: BrowserStatus["progress"];
  error?: { code: RtkInstallErrorCode; detail?: string };
  source?: "managed" | "path";
  version?: string;
  enabled: boolean;
  engines: Record<EngineId, { configured: boolean }>;
  savings?: RtkSavings;
}

export interface RtkSavingsReport {
  savings?: RtkSavings;
  project?: RtkSavings;
}

export interface RtkDay {
  day: string;
  commands: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  percent: number;
  filteredInputTokens?: number;
  filteredSavedTokens?: number;
}

export interface RtkSavings {
  tokens: number;
  percent: number;
  daily?: RtkDay[];
}
