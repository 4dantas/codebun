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
  outcome?: string;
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
