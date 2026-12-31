import type { Usage, UsageRecord, UsageTotals } from "./types";

export const tokenFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheCreationTokens",
  "costUsd",
] as const;
const isUsageAmount = (amount: unknown): amount is number =>
  typeof amount === "number" && Number.isFinite(amount) && amount >= 0;

export function addUsage(left: UsageTotals, right: UsageTotals): UsageTotals {
  const total: UsageTotals = { ...left };
  for (const key of tokenFields)
    if (isUsageAmount(right[key])) total[key] = (left[key] ?? 0) + right[key]!;
  return total;
}

type PreviousUsage = Pick<
  UsageRecord,
  | "sessionTotal"
  | "modelTotals"
  | "approximate"
  | "contextTokens"
  | "contextWindow"
  | "model"
>;

type UsageMetadata = Pick<
  UsageRecord,
  "engine" | "projectId" | "model" | "effort" | "nativeId"
>;

function createDeltaCalculator(cumulative: boolean | undefined) {
  let countersReset = false;
  const amountSince = (reportedAmount: number, priorAmount: number) => {
    if (!cumulative) return reportedAmount;
    if (reportedAmount >= priorAmount) return reportedAmount - priorAmount;
    countersReset = true;
    return reportedAmount;
  };
  const calculateDelta = (reportedTotals: UsageTotals, priorTotals: UsageTotals = {}) => {
    const delta: UsageTotals = {};
    for (const key of tokenFields) {
      const reportedAmount = reportedTotals[key];
      if (isUsageAmount(reportedAmount))
        delta[key] = amountSince(reportedAmount, priorTotals[key] ?? 0);
    }
    return delta;
  };
  return { calculateDelta, didCountersReset: () => countersReset };
}

function totalSoFar(usage: Usage, previous: PreviousUsage | undefined, delta: UsageTotals) {
  const sessionTotal = addUsage(previous?.sessionTotal ?? {}, delta);
  if (usage.cumulative)
    for (const key of tokenFields)
      if (isUsageAmount(usage[key])) sessionTotal[key] = usage[key];
  return sessionTotal;
}

function lacksModelBaseline(usage: Usage, previous: PreviousUsage | undefined) {
  if (!usage.models || !previous || !usage.cumulative || previous.modelTotals) return false;
  return tokenFields.some((key) => previous.sessionTotal[key] !== undefined);
}

function accumulateModelTotals(usage: Usage, previous: PreviousUsage | undefined) {
  if (usage.models)
    return Object.fromEntries(
      Object.entries(usage.models).map(([model, total]) => [
        model,
        usage.cumulative
          ? { ...total }
          : addUsage(previous?.modelTotals?.[model] ?? {}, total),
      ]),
    );
  const hasUnattributedUse = !usage.cumulative && tokenFields.some((key) => (usage[key] ?? 0) > 0);
  return hasUnattributedUse ? undefined : previous?.modelTotals;
}

function usageSource(usage: Usage) {
  if (usage.source) return usage.source;
  if (usage.estimated) return "estimated";
  return usage.cumulative ? "cumulative" : "measured";
}

function contextFields(usage: Usage, previous: PreviousUsage | undefined, model: UsageRecord["model"]) {
  const isWindowReported = isUsageAmount(usage.contextWindow) && usage.contextWindow > 0;
  const rememberedWindow = previous?.model === model ? previous?.contextWindow : undefined;
  return {
    contextTokens: isUsageAmount(usage.contextTokens)
      ? usage.contextTokens
      : previous?.contextTokens,
    contextWindow: isWindowReported ? usage.contextWindow : rememberedWindow,
  };
}

export function normalizeUsage(
  usage: Usage,
  previous: PreviousUsage | undefined,
  metadata: UsageMetadata,
): UsageRecord {
  const { calculateDelta, didCountersReset } = createDeltaCalculator(usage.cumulative);
  const delta = calculateDelta(usage, previous?.sessionTotal);
  const sessionTotal = totalSoFar(usage, previous, delta);
  const hasUnknownModelBaseline = lacksModelBaseline(usage, previous);
  const models =
    !hasUnknownModelBaseline && usage.models
      ? Object.fromEntries(
          Object.entries(usage.models).map(([model, total]) => [
            model,
            calculateDelta(total, previous?.modelTotals?.[model]),
          ]),
        )
      : undefined;
  const source = usageSource(usage);
  const isApproximate = [
    source === "estimated",
    usage.estimated,
    previous?.approximate,
    didCountersReset(),
    hasUnknownModelBaseline,
  ].some(Boolean);
  return {
    version: 2,
    ...metadata,
    source,
    delta,
    sessionTotal,
    models,
    modelTotals: accumulateModelTotals(usage, previous),
    ...contextFields(usage, previous, metadata.model),
    approximate: isApproximate,
  };
}
