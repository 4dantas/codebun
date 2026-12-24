import { providerEngine, type EngineId } from "../types";
import { compareVersions, modelFamily, modelVersion } from "./family";
import { statsKey, type OutcomeStats } from "./types";

export type StatsByModel = Record<string, OutcomeStats>;

export interface DeliveryEvidence {
  count: number;
  acceptance: number;
  costPerAccepted?: number;
}

const minimumSamples = 5;
const minimumPricedSamples = 3;
const inheritedWeight = 0.5;
const maximumInheritedSamples = 10;
const minimumRegressionSamples = 10;
const regressionGap = 0.2;
const betterAcceptanceGap = 0.1;
const toleratedAcceptanceLoss = 0.05;
const worthwhileCostShare = 0.85;
const acceptableCostPremium = 1.25;
const acceptancePrecision = 1000;

const sampleCount = ({ success, failure }: OutcomeStats) => success + failure;
const smoothedAcceptance = (stats: OutcomeStats) =>
  (stats.success + 1) / (sampleCount(stats) + 2);

function addStats(left: OutcomeStats, right: OutcomeStats): OutcomeStats {
  return {
    success: left.success + right.success,
    failure: left.failure + right.failure,
    costUsd: (left.costUsd ?? 0) + (right.costUsd ?? 0),
    priced: (left.priced ?? 0) + (right.priced ?? 0),
  };
}

interface VersionStats {
  version: string;
  stats: OutcomeStats;
}

function familyVersionStats(
  stats: StatsByModel,
  engine: EngineId,
  model: string,
): VersionStats[] {
  const family = modelFamily(model);
  const enginePrefix = statsKey(providerEngine(engine), "");
  const versions = new Map<string, OutcomeStats>();
  for (const [key, modelStats] of Object.entries(stats)) {
    const id = key.slice(enginePrefix.length);
    if (!key.startsWith(enginePrefix) || modelFamily(id) !== family) continue;
    const version = modelVersion(id);
    const known = versions.get(version);
    versions.set(version, known ? addStats(known, modelStats) : modelStats);
  }
  return [...versions]
    .map(([version, versionStats]) => ({ version, stats: versionStats }))
    .sort((left, right) => compareVersions(right.version, left.version));
}

const previousVersionStats = (
  stats: StatsByModel,
  engine: EngineId,
  model: string,
) =>
  familyVersionStats(stats, engine, model).find(
    ({ version }) => compareVersions(version, modelVersion(model)) < 0,
  );

const acceptanceGap = (higher: number, lower: number) =>
  Math.round((higher - lower) * acceptancePrecision) / acceptancePrecision;

const ownStats = (stats: StatsByModel, engine: EngineId, model: string) =>
  stats[statsKey(providerEngine(engine), model)];

export function deliveryEvidence(
  stats: StatsByModel | undefined,
  engine: EngineId,
  model: string,
): DeliveryEvidence | undefined {
  if (!stats) return;
  const own = ownStats(stats, engine, model);
  const previous = previousVersionStats(stats, engine, model)?.stats;
  const weight = previous
    ? Math.min(
        inheritedWeight,
        maximumInheritedSamples / Math.max(1, sampleCount(previous)),
      )
    : 0;
  const combine = (field: keyof OutcomeStats) =>
    (own?.[field] ?? 0) + weight * (previous?.[field] ?? 0);
  const combined = { success: combine("success"), failure: combine("failure") };
  const count = sampleCount(combined);
  if (count < minimumSamples) return;
  const acceptance = smoothedAcceptance(combined);
  const priced = combine("priced");
  return {
    count,
    acceptance,
    ...(priced >= minimumPricedSamples && {
      costPerAccepted: combine("costUsd") / priced / acceptance,
    }),
  };
}

export function versionBeforeRegression(
  stats: StatsByModel | undefined,
  engine: EngineId,
  model: string,
): string | undefined {
  const versions = stats ? familyVersionStats(stats, engine, model) : [];
  const version = modelVersion(model);
  const own = versions.find((entry) => entry.version === version)?.stats;
  const previous = versions.find(
    (entry) => compareVersions(entry.version, version) < 0,
  );
  if (
    !own ||
    !previous ||
    sampleCount(own) < minimumRegressionSamples ||
    sampleCount(previous.stats) < minimumRegressionSamples
  )
    return;
  const loss = acceptanceGap(
    smoothedAcceptance(previous.stats),
    smoothedAcceptance(own),
  );
  return loss >= regressionGap ? previous.version : undefined;
}

export const compareDeliveries = (
  left: DeliveryEvidence,
  right: DeliveryEvidence,
) =>
  (left.costPerAccepted ?? Number.MAX_VALUE) -
    (right.costPerAccepted ?? Number.MAX_VALUE) ||
  right.acceptance - left.acceptance;

export function isBetterDelivery(
  alternative: DeliveryEvidence,
  current: DeliveryEvidence | undefined,
  isSameTier: boolean,
): boolean {
  if (!current) return false;
  const gain = acceptanceGap(alternative.acceptance, current.acceptance);
  const costShare =
    alternative.costPerAccepted !== undefined && current.costPerAccepted
      ? alternative.costPerAccepted / current.costPerAccepted
      : undefined;
  if (costShare !== undefined && costShare <= worthwhileCostShare)
    return gain >= -toleratedAcceptanceLoss;
  if (gain < betterAcceptanceGap) return false;
  return costShare === undefined ? isSameTier : costShare <= acceptableCostPremium;
}
