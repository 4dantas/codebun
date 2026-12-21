import { afterEach, expect, test } from "bun:test";
import { localDayStart } from "../api/local-day";
import { windowRange } from "./shared";

const originalZone = process.env.TZ;
afterEach(() => {
  process.env.TZ = originalZone ?? "";
});

test("the period ends on the local day", () => {
  process.env.TZ = "America/Sao_Paulo";
  expect(windowRange(7, "2026-11-11T01:30:00.000Z")).toMatchObject({ since: "2026-11-04", until: "2026-11-11" });
});

test("local midnights follow a daylight saving change", () => {
  process.env.TZ = "America/New_York";
  const { since, until, dates } = windowRange(7, "2026-11-01T12:00:00.000Z");
  expect(dates).toHaveLength(7);
  expect([localDayStart(since), localDayStart(until)]).toEqual(["2026-10-26T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]);
});
