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

export function normalizeUsage(
  usage: Usage,
  previous:
    | Pick<
        UsageRecord,
        | "sessionTotal"
        | "modelTotals"
        | "approximate"
        | "contextTokens"
        | "contextWindow"
        | "model"
      >
    | undefined,
  metadata: Pick<
    UsageRecord,
    "engine" | "projectId" | "model" | "effort" | "nativeId"
  >,
): UsageRecord {
  let countersReset = false;
  const calculateDelta = (reportedTotals: UsageTotals, priorTotals: UsageTotals = {}) => {
    const delta: UsageTotals = {};
    for (const key of tokenFields) {
      const reportedAmount = reportedTotals[key];
      if (!isUsageAmount(reportedAmount)) continue;
      const priorAmount = priorTotals[key] ?? 0;
      if (usage.cumulative && reportedAmount < priorAmount) countersReset = true;
      delta[key] = usage.cumulative && reportedAmount >= priorAmount ? reportedAmount - priorAmount : reportedAmount;
    }
    return delta;
  };
  const delta = calculateDelta(usage, previous?.sessionTotal);
  const sessionTotal = addUsage(previous?.sessionTotal ?? {}, delta);
  if (usage.cumulative)
    for (const key of tokenFields)
      if (isUsageAmount(usage[key])) sessionTotal[key] = usage[key];
  const hasUnknownModelBaseline =
    !!usage.models &&
    !!previous &&
    tokenFields.some((key) => previous.sessionTotal[key] !== undefined) &&
    !previous.modelTotals &&
    !!usage.cumulative;
  const models =
    !hasUnknownModelBaseline && usage.models
      ? Object.fromEntries(
          Object.entries(usage.models).map(([model, total]) => [
            model,
            calculateDelta(total, previous?.modelTotals?.[model]),
          ]),
        )
      : undefined;
  const modelTotals = usage.models
    ? Object.fromEntries(
        Object.entries(usage.models).map(([model, total]) => [
          model,
          usage.cumulative
            ? { ...total }
            : addUsage(previous?.modelTotals?.[model] ?? {}, total),
        ]),
      )
    : !usage.cumulative && tokenFields.some((key) => (usage[key] ?? 0) > 0)
      ? undefined
      : previous?.modelTotals;
  const source =
    usage.source ??
    (usage.estimated
      ? "estimated"
      : usage.cumulative
        ? "cumulative"
        : "measured");
  return {
    version: 2,
    ...metadata,
    source,
    delta,
    sessionTotal,
    models,
    modelTotals,
    contextTokens: isUsageAmount(usage.contextTokens)
      ? usage.contextTokens
      : previous?.contextTokens,
    contextWindow:
      isUsageAmount(usage.contextWindow) && usage.contextWindow > 0
        ? usage.contextWindow
        :
          previous?.model === metadata.model
          ? previous?.contextWindow
          : undefined,
    approximate:
      source === "estimated" ||
      !!usage.estimated ||
      !!previous?.approximate ||
      countersReset ||
      hasUnknownModelBaseline,
  };
}
