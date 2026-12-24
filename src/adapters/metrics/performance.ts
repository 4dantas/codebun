import type { PerformanceSample, PerformanceSummary } from "../../domain/performance";
import { durationBetween } from "../../domain/task-metrics";
import { settledStates, type Task } from "../../domain/types";
import type { MetricsScope } from "./scope";

const PERCENTILE = 0.95;

function percentile95(durations: number[]) {
  durations.sort((left, right) => left - right);
  return durations[Math.ceil(durations.length * PERCENTILE) - 1];
}

export function measurePerformance(scope: MetricsScope) {
  const gitDurations: number[] = [];
  const waits: number[] = [];
  const summary: PerformanceSummary = {
    goalTurns: 0, automaticTurns: 0, stalledTurns: 0,
    bridgeFailures: 0, bridgeRecoveries: 0,
    gitRefreshes: 0, gitCommands: 0, gitShared: 0,
    resourceSamples: 0, criticalSamples: 0, peakBuilds: 0,
    queueSamples: 0, finishedTasks: 0, completedTasks: 0,
  };
  function add(sample: PerformanceSample, at: string) {
    if (!scope.includes(sample.projectId, at)) return;
    switch (sample.kind) {
      case "bridge":
        summary.bridgeFailures++;
        if (sample.recovered) summary.bridgeRecoveries++;
        break;
      case "goal":
        summary.goalTurns++;
        if (sample.automatic) summary.automaticTurns++;
        if (!sample.progressed) summary.stalledTurns++;
        break;
      case "git":
        summary.gitRefreshes++;
        summary.gitCommands += sample.commands;
        summary.gitShared += sample.shared;
        gitDurations.push(sample.durationMs);
        break;
      case "resources":
        summary.resourceSamples += sample.samples;
        summary.peakBytes = Math.max(summary.peakBytes ?? 0, sample.peakBytes);
        summary.criticalSamples += sample.critical;
        if (sample.memoryKills !== undefined)
          summary.memoryKills = (summary.memoryKills ?? 0) + sample.memoryKills;
        summary.peakBuilds = Math.max(summary.peakBuilds, sample.peakBuilds);
    }
  }
  function summarize(tasks: readonly Task[]) {
    for (const task of tasks) {
      if (!scope.includes(task.rootId, task.startedAt ?? task.createdAt)) continue;
      const wait = durationBetween(task.createdAt, task.startedAt);
      if (wait !== undefined) waits.push(wait);
      if (settledStates.includes(task.state)) summary.finishedTasks++;
      if (task.state === "completed") summary.completedTasks++;
    }
    summary.queueSamples = waits.length;
    if (!Object.values(summary).some(Boolean)) return undefined;
    summary.gitP95Ms = percentile95(gitDurations);
    summary.queueP95Ms = percentile95(waits);
    return summary;
  }
  return { add, summarize };
}
