import type { Limits } from "../domain/limits";
import { t } from "../i18n/core";
import type { Preferences } from "../ports/persistence";

export type { Limits } from "../domain/limits";

export const limitRange = {
  maxActors: { min: 1, max: 32 },
  maxDepth: { min: 0, max: 8 },
} as const;
export const limitKeys = ["maxActors", "maxDepth"] as const;
export const isLimitInRange = (
  value: unknown,
  key: keyof Limits,
): value is number =>
  Number.isInteger(value) &&
  (value as number) >= limitRange[key].min &&
  (value as number) <= limitRange[key].max;
export function checkLimits(limits: Limits) {
  if (!limitKeys.every((key) => isLimitInRange(limits[key], key)))
    throw new Error(t("core.invalidLimits"));
}
export function savedLimits(store: Preferences): Partial<Limits> {
  let saved: Partial<Record<keyof Limits, unknown>> | null = null;
  try {
    saved = JSON.parse(store.preference("delegation-limits") || "{}");
  } catch {}
  const limits: Partial<Limits> = {};
  for (const key of limitKeys) {
    const value = saved?.[key];
    if (isLimitInRange(value, key)) limits[key] = value;
  }
  return limits;
}
interface LimitSources {
  requested: number | undefined;
  saved: Partial<Limits>;
  environmentVariable: string;
  fallback: number;
}

export function initialLimit(
  key: keyof Limits,
  { requested, saved, environmentVariable, fallback }: LimitSources,
): number {
  const sources = [
    requested,
    saved[key],
    Number(process.env[environmentVariable] || NaN),
    fallback,
  ];
  return sources.find((value) => isLimitInRange(value, key)) as number;
}
