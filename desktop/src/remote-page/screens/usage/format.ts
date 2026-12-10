import type {
  EngineId,
  Locale,
  Usage,
  UsageWindow,
} from "../../../contracts/protocol";
import { isFiniteNumber, remainingPercent } from "../../../../../src/presentation/usage-visuals";
import { formatNumber } from "../../../../../src/presentation/format";

export { isFiniteNumber };

export function sumUsage(
  rows: { id: string; engine?: EngineId; usage: Usage }[],
  key: "inputTokens" | "outputTokens" | "costUsd",
) {
  const sessions = new Map<string, number | undefined>();
  for (const row of rows) {
    const usage = row.usage;
    const id = usage.nativeId
      ? JSON.stringify([usage.engine ?? row.engine, usage.nativeId])
      : row.id;
    const previous = sessions.get(id);
    const value = usage[key];
    sessions.set(
      id,
      isFiniteNumber(value) ? Math.max(previous ?? 0, value) : previous,
    );
  }
  const values = [...sessions.values()].filter(isFiniteNumber);
  return {
    value: values.length
      ? values.reduce((total, value) => total + value, 0)
      : undefined,
    partial: values.length < sessions.size,
  };
}

export function usedPercent(window: UsageWindow) {
  if (isFiniteNumber(window.usedPercent))
    return window.usedPercent >= 0 && window.usedPercent <= 100
      ? window.usedPercent
      : undefined;
  const remaining = remainingPercent(window);
  return remaining === undefined ? undefined : 100 - remaining;
}

export const usageLevel = (used: number) =>
  used >= 90 ? "error" : used >= 70 ? "warning" : "ok";

export function percent(value: number, locale: Locale) {
  const formatted = (amount: number) =>
    formatNumber(amount, locale, { maximumFractionDigits: 1 });
  if (value > 0 && value < 0.1) return `<${formatted(0.1)}`;
  if (value > 99.9 && value < 100) return `>${formatted(99.9)}`;
  return formatted(value);
}
