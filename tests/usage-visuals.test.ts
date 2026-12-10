import { expect, test } from "bun:test";
import type { AgentUsage, UsageWindow } from "../src/domain/types";
import {
  formatPercent,
  remainingBar,
  remainingPercent,
} from "../src/presentation/usage-visuals";

const report = (
  engine: AgentUsage["engine"],
  windows: UsageWindow[],
): AgentUsage => ({
  engine,
  status: "available",
  checkedAt: "2026-11-06T12:00:00Z",
  windows,
});

test("quota bars distinguish exhausted, full and unknown allowances without inventing a denominator", () => {
  expect(remainingPercent({ name: "weekly", usedPercent: 100 })).toBe(0);
  expect(remainingPercent({ name: "weekly", usedPercent: 0 })).toBe(100);
  expect(remainingPercent({ name: "credits", remaining: 90, limit: 100 })).toBe(
    90,
  );
  expect(remainingPercent({ name: "credits", remaining: 0, limit: 100 })).toBe(
    0,
  );
  for (const window of [
    { name: "unknown" },
    { name: "missing denominator", remaining: 90 },
    { name: "zero denominator", remaining: 0, limit: 0 },
    { name: "invalid", usedPercent: NaN },
    { name: "invalid", usedPercent: Infinity },
    { name: "invalid", usedPercent: -10 },
    { name: "invalid", usedPercent: 101 },
    { name: "invalid", remaining: -1, limit: 100 },
    { name: "invalid", remaining: 110, limit: 100 },
  ])
    expect(remainingPercent(window)).toBeUndefined();
  expect(remainingBar(0, 12)).toEqual({ filled: "", empty: "─".repeat(12) });
  expect(remainingBar(100, 12)).toEqual({ filled: "━".repeat(12), empty: "" });
  expect(formatPercent(0.01)).toBe("<0,1");
  expect(formatPercent(99.99)).toBe(">99,9");
  expect(remainingBar(0.01, 12).filled.length).toBe(1);
  expect(remainingBar(99.99, 12).empty.length).toBe(1);
});
