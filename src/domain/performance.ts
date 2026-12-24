export interface GitRefresh {
  kind: "git";
  commands: number;
  shared: number;
  durationMs: number;
}

export type PerformanceSample = { projectId: string } & (
  | GitRefresh
  | { kind: "goal"; progressed: boolean; automatic: boolean }
  | { kind: "bridge"; recovered: boolean }
  | { kind: "resources"; peakBytes: number; samples: number; critical: number; memoryKills?: number; peakBuilds: number }
);

export interface PerformanceSummary {
  goalTurns: number;
  automaticTurns: number;
  stalledTurns: number;
  bridgeFailures: number;
  bridgeRecoveries: number;
  gitRefreshes: number;
  gitCommands: number;
  gitShared: number;
  gitP95Ms?: number;
  resourceSamples: number;
  peakBytes?: number;
  criticalSamples: number;
  memoryKills?: number;
  peakBuilds: number;
  queueSamples: number;
  queueP95Ms?: number;
  finishedTasks: number;
  completedTasks: number;
}
