import type { EngineId, TaskState, ToolKind, UsageTotals } from "./types";

export interface MetricsFilter {
  previousSince?: string;
  projectId?: string;
  since?: string;
  until?: string;
}

export interface UsageBucket extends UsageTotals {
  day: string;
  projectId: string;
  engine: EngineId;
  model?: string;
  effort?: string;
  reports: number;
  approximate: boolean;
}

export interface OutcomeBucket {
  engine: EngineId;
  projectId: string;
  outcome: TaskState;
  count: number;
  durationMs: number;
  timedCount: number;
  approximate: boolean;
}

export interface DelegateBucket extends OutcomeBucket {
  editing: boolean;
}

export interface ModelBucket {
  engine: EngineId;
  projectId: string;
  model?: string;
  effort?: string;
  sessions: number;
  approximate: boolean;
}

export interface ToolBucket {
  engine?: EngineId;
  projectId: string;
  kind: ToolKind;
  count: number;
  failed: number;
  approximate: boolean;
}

export interface Metrics {
  previousPerformance?: import("./performance").PerformanceSummary;
  performance?: import("./performance").PerformanceSummary;
  usage: UsageBucket[];
  delegates: DelegateBucket[];
  nativeAgents: OutcomeBucket[];
  models: ModelBucket[];
  tools: ToolBucket[];
  permissions: {
    asked: number;
    answered: number;
    allowed: number;
    denied: number;
    questions: number;
  };
  calls: {
    started: number;
    ended: number;
    durationMs: number;
    approximate: boolean;
  };
  dictations: {
    count: number;
    characters: number;
    durationMs: number;
    failed: number;
  };
  errors: number;
  approximate: boolean;
  toolRetentionDays: 30;
}
