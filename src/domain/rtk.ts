import type { EngineId } from "./types";

export interface RtkStatus {
  available: boolean;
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
