import { expect, test } from "bun:test";
import { percent, usageLevel, usedPercent } from "./format";

test("used share comes only from what the agent reported", () => {
  expect(usedPercent({ name: "5 h", usedPercent: 38 })).toBe(38);
  expect(usedPercent({ name: "credits", remaining: 120, limit: 480 })).toBe(75);
  expect(usedPercent({ name: "credits", remaining: 120 })).toBeUndefined();
  expect(usedPercent({ name: "odd", usedPercent: 140 })).toBeUndefined();
});

test("used share at the ends, and nothing invented outside them", () => {
  expect(usedPercent({ name: "empty", usedPercent: 0 })).toBe(0);
  expect(usedPercent({ name: "full", usedPercent: 100 })).toBe(100);
  expect(usedPercent({ name: "decimal", usedPercent: 12.3 })).toBe(12.3);
  expect(
    usedPercent({ name: "over", usedPercent: 103, remaining: 0, limit: 100, unit: "%" }),
  ).toBeUndefined();
  expect(usedPercent({ name: "negative", usedPercent: -1 })).toBeUndefined();
  expect(usedPercent({ name: "spent", remaining: 0, limit: 480 })).toBe(100);
  expect(usedPercent({ name: "untouched", remaining: 480, limit: 480 })).toBe(0);
  expect(usedPercent({ name: "no limit", remaining: 0, limit: 0 })).toBeUndefined();
  expect(usedPercent({ name: "more than all", remaining: 500, limit: 480 })).toBeUndefined();
  expect(usedPercent({ name: "nothing" })).toBeUndefined();
});

test("pressure thresholds", () => {
  expect([0, 69.9, 70, 89.9, 90, 100, 140].map(usageLevel)).toEqual([
    "ok",
    "ok",
    "warning",
    "warning",
    "error",
    "error",
    "error",
  ]);
});

test("percent never rounds to an absolute 0 or 100", () => {
  expect(percent(0.04, "en")).toBe("<0.1");
  expect(percent(99.96, "pt")).toBe(">99,9");
  expect(percent(61, "pt")).toBe("61");
  expect(percent(12.34, "pt")).toBe("12,3");
});

test("percent at the ends and beyond them", () => {
  expect(percent(0, "en")).toBe("0");
  expect(percent(100, "en")).toBe("100");
  expect(percent(0.1, "en")).toBe("0.1");
  expect(percent(99.9, "pt")).toBe("99,9");
  expect(percent(99.94, "en")).toBe(">99.9");
  expect(percent(140, "en")).toBe("140");
  expect(percent(103.25, "pt")).toBe("103,3");
});
