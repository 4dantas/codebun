import type { UsageWindow } from "../domain/types";

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function remainingPercent(window: UsageWindow): number | undefined {
  if (
    isFiniteNumber(window.usedPercent) &&
    window.usedPercent >= 0 &&
    window.usedPercent <= 100
  )
    return 100 - window.usedPercent;
  return remainingShare(window);
}

function remainingShare({ remaining, limit }: UsageWindow): number | undefined {
  if (!isFiniteNumber(remaining) || !isFiniteNumber(limit)) return undefined;
  const isWithinLimit = limit > 0 && remaining >= 0 && remaining <= limit;
  return isWithinLimit ? (remaining / limit) * 100 : undefined;
}

export function formatPercent(percent: number): string {
  if (percent > 0 && percent < 0.1) return "<0,1";
  if (percent > 99.9 && percent < 100) return ">99,9";
  return Number(percent.toFixed(1)).toString().replace(".", ",");
}

export function remainingBar(
  percent: number,
  cells: number,
): { filled: string; empty: string } {
  const width = Math.max(1, Math.floor(cells));
  const filledCells =
    percent <= 0
      ? 0
      : percent >= 100
        ? width
        : Math.min(width - 1, Math.max(1, Math.round((percent / 100) * width)));
  return { filled: "━".repeat(filledCells), empty: "─".repeat(width - filledCells) };
}
