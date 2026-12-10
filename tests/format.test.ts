import { expect, test } from "bun:test";
import { formatBytes, formatClockTime, formatCompactNumber, formatDateTime, formatDuration, formatNumber, localeTag, formatRelativeTime, formatUsd } from "../src/presentation/format";

const now = Date.parse("2026-11-10T12:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

test("one locale tag per language, for every date and number", () => {
  expect([localeTag("pt"), localeTag("en")]).toEqual(["pt-BR", "en-US"]);
});

test("duration reads the same everywhere and never goes negative", () => {
  expect([-5, 0, 9_000, 59_999, 60_000, 95_000, 3_599_000, 3_600_000, 3_723_000, Number.NaN].map((milliseconds) => formatDuration(milliseconds))).toEqual([
    "0s", "0s", "9s", "59s", "1min", "1min 35s", "59min 59s", "1h", "1h 2min", "0s",
  ]);
  expect([formatDuration(42_000, true), formatDuration(95_000, true), formatDuration(3_723_000, true)]).toEqual(["42s", "1min", "1h 2min"]);
});

test("clock is HH:MM in the locale, empty for a broken date", () => {
  const timestamp = new Date(2026, 0, 10, 14, 5).toISOString();
  expect(formatClockTime(timestamp, "pt")).toBe("14:05");
  expect(formatClockTime(timestamp, "en")).toMatch(/^02:05\sPM$/);
  expect(formatClockTime("soon", "pt")).toBe("");
});

test("dateTime is the medium date and short time, empty for a broken date", () => {
  const timestamp = new Date(2026, 0, 10, 14, 5).toISOString();
  expect(formatDateTime(timestamp, "pt")).toBe("10 de jan. de 2026, 14:05");
  expect(formatDateTime(timestamp, "en")).toMatch(/^Jan 10, 2026, 2:05\sPM$/);
  expect(formatDateTime("not a date", "pt")).toBe("");
});

test("dateTime accepts timestamps and keeps each presentation independent", () => {
  const timestamp = Date.UTC(2026, 0, 10, 14, 5, 9);
  const calendar = { day: "2-digit", month: "2-digit", timeZone: "UTC" } as const;
  const time = { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "UTC" } as const;
  expect(formatDateTime(timestamp, "pt", calendar)).toBe("10/01");
  expect(formatDateTime(timestamp, "en", calendar)).toBe("01/10");
  expect(formatDateTime(timestamp, "pt", time)).toBe("14:05:09");
  expect(formatDateTime(timestamp, "en", time)).toMatch(/^2:05:09\sPM$/);
  expect(formatDateTime(NaN, "en", time)).toBe("");
});

test("relative picks the unit that reads naturally, in the locale", () => {
  expect(formatRelativeTime(ago(0), "en", now)).toBe("now");
  expect(formatRelativeTime(ago(-0.3), "en", now)).toBe("now");
  expect(formatRelativeTime(ago(14), "en", now)).toBe("14 minutes ago");
  expect(formatRelativeTime(ago(14), "pt", now)).toBe("há 14 minutos");
  expect(formatRelativeTime(ago(-59.4), "en", now)).toBe("in 59 minutes");
  expect(formatRelativeTime(ago(-59.6), "en", now)).toBe("in 1 hour");
  expect(formatRelativeTime(ago(60 * 5), "en", now)).toBe("5 hours ago");
  expect(formatRelativeTime(ago(60 * 26), "en", now)).toBe("yesterday");
  expect(formatRelativeTime(ago(-60 * 72), "en", now)).toBe("in 3 days");
  expect(formatRelativeTime(ago(60 * 24 * 3), "pt", now)).toBe("há 3 dias");
  expect(formatRelativeTime(ago(60 * 24 * 90), "en", now)).toBe("3 months ago");
  expect(formatRelativeTime("", "en", now)).toBe("");
});

test("numbers, money and sizes follow the locale", () => {
  expect(formatCompactNumber(24_400, "pt")).toMatch(/^24,4\smil$/);
  expect(formatCompactNumber(24_400, "en")).toBe("24.4K");
  expect(formatUsd(1.5, "en")).toBe("$1.50");
  expect(formatUsd(1.5, "pt")).toMatch(/^US\$\s1,50$/);
  expect(formatNumber(1234.5, "pt")).toBe("1.234,5");
  expect([formatBytes(0, "en"), formatBytes(512, "en"), formatBytes(1_500_000, "en"), formatBytes(2_340_000_000, "pt")]).toEqual([
    "0 byte", "512 byte", "1.5 MB", "2,3 GB",
  ]);
});
