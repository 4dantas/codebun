import { t } from "../../i18n/core";
import type { AgentUsage, UsageWindow } from "../../domain/types";
import { nonEmptyText } from "./model-settings";
import { finiteNumber, percentWindow, usageResult } from "./usage-report";

export { usageFailure, usageResult } from "./usage-report";
export { antigravityUsage, cursorUsage, openCodeUsage } from "./usage-spend";

function codexWindowDuration(minutes: number | undefined, fallback: string) {
  if (!minutes) return fallback;
  if (minutes % 1440 === 0) return t("usage.days", { n: minutes / 1440 });
  if (minutes % 60 === 0) return t("usage.hours", { n: minutes / 60 });
  return `${minutes} min`;
}

function codexCreditsWindow(
  label: string,
  credits: any,
): UsageWindow | undefined {
  if (!credits || credits.unlimited) return;
  if (credits.balance == null || !String(credits.balance).trim()) return;
  const balance = Number(credits.balance);
  if (!Number.isFinite(balance)) return;
  return {
    name: `${label} · ${t("usage.credits")}`,
    remaining: balance,
    unit: t("usage.credits"),
  };
}

function codexGroupWindows(group: any) {
  const label = nonEmptyText(group.limitName || group.limitId) || "Codex";
  const windows: UsageWindow[] = [];
  for (const slot of ["primary", "secondary"]) {
    const limit = group[slot];
    if (!limit) continue;
    const duration = codexWindowDuration(
      finiteNumber(limit.windowDurationMins),
      slot,
    );
    const usedPercent = finiteNumber(limit.usedPercent);
    if (usedPercent === undefined) continue;
    windows.push(
      percentWindow(`${label} · ${duration}`, usedPercent, limit.resetsAt),
    );
  }
  const credits = codexCreditsWindow(label, group.credits);
  if (credits) windows.push(credits);
  return windows;
}

export function codexUsage(payload: any): AgentUsage {
  const groups =
    payload.rateLimitsByLimitId &&
    Object.keys(payload.rateLimitsByLimitId).length
      ? Object.values(payload.rateLimitsByLimitId)
      : payload.rateLimits
        ? [payload.rateLimits]
        : [];
  return usageResult(
    "codex",
    (groups as any[]).flatMap(codexGroupWindows),
    "Codex App Server · account/rateLimits/read",
  );
}

function claudeLimitWindows(limits: any) {
  const week = t("usage.days", { n: 7 });
  const namedLimits: Record<string, string> = {
    five_hour: t("usage.hours", { n: 5 }),
    seven_day: week,
    seven_day_oauth_apps: `${t("usage.oauthApps")} · ${week}`,
    seven_day_opus: `Opus · ${week}`,
    seven_day_sonnet: `Sonnet · ${week}`,
  };
  const windows: UsageWindow[] = [];
  const addUtilization = (name: string, limit: any) => {
    if (finiteNumber(limit.utilization) !== undefined)
      windows.push(percentWindow(name, limit.utilization, limit.resets_at));
  };
  for (const [key, name] of Object.entries(namedLimits))
    if (limits[key]) addUtilization(name, limits[key]);
  for (const scoped of limits.model_scoped || [])
    addUtilization(
      `${nonEmptyText(scoped.display_name) || t("usage.model")} · ${week}`,
      scoped,
    );
  const extra = limits.extra_usage;
  if (extra?.is_enabled && finiteNumber(extra.utilization) !== undefined)
    windows.push({
      name: t("usage.extra"),
      usedPercent: extra.utilization,
      resetsAt: undefined,
    });
  return windows;
}

function claudeSessionUsage(session: any): AgentUsage["session"] {
  const perModel: any[] = Object.values(session.model_usage || {});
  const sum = (count: "inputTokens" | "outputTokens") =>
    perModel.reduce(
      (total, model) => total + (finiteNumber(model[count]) || 0),
      0,
    );
  return {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    costUsd: finiteNumber(session.total_cost_usd),
    cumulative: true,
    estimated: true,
  };
}

export function claudeUsage(payload: any): AgentUsage {
  const limits = payload.rate_limits;
  const report = usageResult(
    "claude",
    payload.rate_limits_available && limits ? claudeLimitWindows(limits) : [],
    "Claude Code · SDK usage (experimental)",
    payload.rate_limits_available
      ? undefined
      : t("usage.subscriptionUnavailable"),
  );
  if (payload.session) report.session = claudeSessionUsage(payload.session);
  return report;
}
