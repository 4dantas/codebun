import type { PerformanceSample, PerformanceSummary } from "../../domain/performance";
import { durationBetween } from "../../domain/task-metrics";
import { settledStates, type Task } from "../../domain/types";
import type { MetricsScope } from "./scope";

const PERCENTILE = 0.95;

function percentile95(durations: number[]) {
  durations.sort((left, right) => left - right);
  return durations[Math.ceil(durations.length * PERCENTILE) - 1];
}

interface PerformanceTally {
  summary: PerformanceSummary;
  gitDurations: number[];
  waits: number[];
}

type SampleOf<Kind> = Extract<PerformanceSample, { kind: Kind }>;

type SampleRecorders = {
  [Kind in PerformanceSample["kind"]]: (
    tally: PerformanceTally,
    sample: SampleOf<Kind>,
  ) => void;
};

const sampleRecorders: SampleRecorders = {
  bridge({ summary }, sample) {
    summary.bridgeFailures++;
    if (sample.recovered) summary.bridgeRecoveries++;
  },
  goal({ summary }, sample) {
    summary.goalTurns++;
    if (sample.automatic) summary.automaticTurns++;
    if (!sample.progressed) summary.stalledTurns++;
  },
  git({ summary, gitDurations }, sample) {
    summary.gitRefreshes++;
    summary.gitCommands += sample.commands;
    summary.gitShared += sample.shared;
    gitDurations.push(sample.durationMs);
  },
  resources({ summary }, sample) {
    summary.resourceSamples += sample.samples;
    summary.peakBytes = Math.max(summary.peakBytes ?? 0, sample.peakBytes);
    summary.criticalSamples += sample.critical;
    if (sample.memoryKills !== undefined)
      summary.memoryKills = (summary.memoryKills ?? 0) + sample.memoryKills;
    summary.peakBuilds = Math.max(summary.peakBuilds, sample.peakBuilds);
  },
};

function emptySummary(): PerformanceSummary {
  return {
    goalTurns: 0, automaticTurns: 0, stalledTurns: 0,
    bridgeFailures: 0, bridgeRecoveries: 0,
    gitRefreshes: 0, gitCommands: 0, gitShared: 0,
    resourceSamples: 0, criticalSamples: 0, peakBuilds: 0,
    queueSamples: 0, finishedTasks: 0, completedTasks: 0,
  };
}

function recordTask({ summary, waits }: PerformanceTally, task: Task) {
  const wait = durationBetween(task.createdAt, task.startedAt);
  if (wait !== undefined) waits.push(wait);
  if (settledStates.includes(task.state)) summary.finishedTasks++;
  if (task.state === "completed") summary.completedTasks++;
}

export function measurePerformance(scope: MetricsScope) {
  const tally: PerformanceTally = {
    summary: emptySummary(),
    gitDurations: [],
    waits: [],
  };
  const { summary, gitDurations, waits } = tally;
  function add(sample: PerformanceSample, at: string) {
    if (!scope.includes(sample.projectId, at)) return;
    const { kind } = sample;
    if (typeof kind !== "string" || !Object.hasOwn(sampleRecorders, kind)) return;
    const recordSample = sampleRecorders[kind] as (
      tally: PerformanceTally,
      sample: PerformanceSample,
    ) => void;
    recordSample(tally, sample);
  }
  function summarize(tasks: readonly Task[]) {
    for (const task of tasks)
      if (scope.includes(task.rootId, task.startedAt ?? task.createdAt))
        recordTask(tally, task);
    summary.queueSamples = waits.length;
    if (!Object.values(summary).some(Boolean)) return undefined;
    summary.gitP95Ms = percentile95(gitDurations);
    summary.queueP95Ms = percentile95(waits);
    return summary;
  }
  return { add, summarize };
}
