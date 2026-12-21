import { localDay } from "../api/local-day";
import type { Metrics, RtkSavingsReport } from "../api/host";

export const periodChoices = [7, 30, 90] as const;
export type PeriodDays = (typeof periodChoices)[number];

export const scopeChoices = ["project", "all"] as const;
export type Scope = (typeof scopeChoices)[number];

export interface DashboardQuery {
  days?: PeriodDays;
  scope?: Scope;
  now?: string;
}

export interface DashboardData {
  days: PeriodDays;
  scope: Scope;
  projectId: string;
  projectName: string;
  since: string;
  until: string;
  dates: string[];
  metrics: Metrics;
  rtk: RtkSavingsReport;
}

export type Requests = {
  load: { input: DashboardQuery; output: DashboardData };
};

export type Notices = Record<string, never>;

export function parseDays(value: unknown): PeriodDays | undefined {
  const days = typeof value === "string" ? Number(value) : value;
  return days === 7 || days === 30 || days === 90 ? days : undefined;
}

export function parseScope(value: unknown): Scope | undefined {
  return value === "project" || value === "all" ? value : undefined;
}

function todayIn(now: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(now)) return now;
  const moment = new Date(now);
  return localDay(Number.isNaN(moment.getTime()) ? new Date() : moment);
}

export function windowRange(
  days: PeriodDays,
  now: string = new Date().toISOString(),
): { since: string; until: string; dates: string[] } {
  const [year = 1970, month = 1, day = 1] = todayIn(now).split("-").map(Number);
  const isoDay = (offset: number) =>
    new Date(Date.UTC(year, month - 1, day + offset))
      .toISOString()
      .slice(0, 10);
  const dates: string[] = [];
  for (let i = -(days - 1); i <= 0; i++) dates.push(isoDay(i));
  return {
    since: dates[0]!,
    until: isoDay(1),
    dates,
  };
}
