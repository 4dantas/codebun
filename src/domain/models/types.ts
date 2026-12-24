import type { EngineId, ModelOption } from "../types";

export const taskKinds = [
  "quick",
  "implement",
  "review",
  "frontend",
  "docs",
  "debug",
  "architecture",
  "long",
  "research",
  "image",
] as const;
export type TaskKind = (typeof taskKinds)[number];

export const tiers = ["fast", "balanced", "strong"] as const;
export type Tier = (typeof tiers)[number];

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelFacts {
  vision?: boolean;
  context?: number;
  price?: ModelPrice;
}

export interface ProfileSource {
  title: string;
  url?: string;
  date: string;
}

export interface ModelProfile {
  family: string;
  engines?: EngineId[];
  checkedVersion?: string;
  tier: Tier;
  goodAt: TaskKind[];
  facts: ModelFacts;
  sources: ProfileSource[];
  status: "verified" | "proposed";
  note?: string;
}

export interface ProfiledModel {
  engine: EngineId;
  model: ModelOption;
  profile?: ModelProfile;
  inherited?: boolean;
  newest: boolean;
}

export const learningModes = ["off", "shadow", "on"] as const;
export type LearningMode = (typeof learningModes)[number];

export interface OutcomeStats {
  success: number;
  failure: number;
  costUsd?: number;
  priced?: number;
}
export const statsKey = (engine: EngineId, model: string) => `${engine}:${model}`;

export interface RouteRequest {
  task: TaskKind;
  tier?: Tier;
  avoid?: EngineId[];
  avoidFamilies?: string[];
  effort?: string;
  stats?: Record<string, OutcomeStats>;
  learning?: LearningMode;
}

export interface RouteChoice {
  engine: EngineId;
  model?: string;
  effort?: string;
  reason: string;
  tier?: Tier;
  capped?: Tier;
  shadow?: { engine: EngineId; model?: string; reason: string };
}

export interface EngineCapabilities {
  edits: boolean;
  imageGeneration?: boolean;
  web?: boolean;
}
