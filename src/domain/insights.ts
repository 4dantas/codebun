import type { TaskKind, Tier } from "./models/types";
import type { EngineId, TaskState } from "./types";

export type Phase = "planning" | "editing" | "running" | "waiting" | "delegating";

export interface Segment {
  phase: Phase;
  start: string;
  end: string;
  durationMs: number;
}

export interface ReportedCost {
  costUsd?: number;
  costPartial?: boolean;
}

export interface EngineNumbers extends ReportedCost {
  engine: EngineId;
  model?: string;
  inputTokens: number;
  outputTokens: number;
}

export interface DelegateNumbers extends ReportedCost {
  id: string;
  name?: string;
  engine: EngineId;
  model?: string;
  state: TaskState;
  durationMs?: number;
  editing: boolean;
  tokens: number;
  usageReported?: boolean;
  outcome?: string;
}

export interface OrchestrationNumbers {
  tasks: number;
  queue?: { tasks: number; totalMs: number; maxMs: number };
  execution?: { tasks: number; wallMs: number; sumMs: number };
  retries: { tasks: number; timed?: number; withUsage?: number; durationMs?: number; tokens?: number };
  changes: {
    total: number;
    integrated: number;
    conflicted: number;
    failedAttempts?: number;
    preparationMs?: number;
    integrationMs?: number;
  };
  tasksWithUsage: number;
}

export interface DeliveryCost {
  kind: TaskKind;
  engine: EngineId;
  model: string;
  tier: Tier;
  attempts: number;
  accepted: number;
  priced: number;
  costUsd: number;
  costPerAcceptedUsd?: number;
  lowerCostPeer?: { engine: EngineId; model: string };
}

export interface Orchestration extends OrchestrationNumbers {
  deliveryCosts?: DeliveryCost[];
  byKind: (OrchestrationNumbers & { kind?: TaskKind })[];
}

export interface Comparison extends ReportedCost {
  engine: EngineId;
  tasks: number;
  completed: number;
  failed: number;
  durationMs: number;
  tokens: number;
}

export interface Numbers {
  durationMs: number;
  activeMs: number;
  turns: number;
  engines: EngineNumbers[];
  delegates: DelegateNumbers[];
  comparison?: Comparison[];
  orchestration?: Orchestration;
  approximate: boolean;
}

export type ProblemKind =
  | "repeated-error"
  | "test-recovered"
  | "test-failing"
  | "long-wait"
  | "task-cancelled"
  | "task-failed";

export interface Problem {
  id: string;
  kind: ProblemKind;
  subject: string;
  count: number;
  durationMs?: number;
  messageId?: number;
  actorId?: string;
  at: string;
}

export interface Report {
  version: 1;
  conversationId: string;
  title: string;
  engine: EngineId;
  request?: string;
  timeline: Segment[];
  numbers: Numbers;
  problems: Problem[];
}

export const readingSizes = ["XS", "S", "M", "L", "XL"] as const;
export type ReadingSize = (typeof readingSizes)[number];

export interface Reading {
  kind: string;
  size: ReadingSize;
  impacts: { problem: string; impact: string }[];
  rewrite: string;
}

export interface SavedInsights {
  report: Report;
  generatedAt: string;
  reading?: Reading & { generatedAt: string };
}
