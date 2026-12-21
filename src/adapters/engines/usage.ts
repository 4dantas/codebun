import { t } from "../../i18n/core";
import { formatCompactNumber, formatUsd } from "../../presentation/format";
import { nativeAuthenticationError } from "./native-authentication";
import type { AgentUsage, EngineId, UsageWindow } from "../../domain/types";
import { NativeRpcError } from "./rpc";
import { nonEmptyText } from "./model-settings";
const finiteNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
function timestamp(value: unknown) {
  const date =
    typeof value === "number"
      ? new Date(value * 1000)
      : typeof value === "string"
        ? new Date(value)
        : undefined;
  return date && Number.isFinite(date.getTime())
    ? date.toISOString()
    : undefined;
}
export function usageResult(
  engine: EngineId,
  windows: UsageWindow[],
  source: string,
  summary?: string,
): AgentUsage {
  return {
    engine,
    status: windows.length ? "available" : "unavailable",
    checkedAt: new Date().toISOString(),
    windows,
    source,
    summary:
      summary ||
      (windows.length ? t("usage.limitsReported") : t("usage.noLimits")),
  };
}
export function usageFailure(
  engine: EngineId,
  error: unknown,
  source: string,
): AgentUsage {
  const auth = nativeAuthenticationError(error, engine);
  const unsupported =
    (error instanceof NativeRpcError && error.code === -32601) ||
    (error instanceof Error &&
      /not supported|unsupported|unknown (?:method|control|request)|method not found/i.test(
        error.message,
      ));
  const timeout =
    error instanceof Error &&
    /excedeu|tempo excedido|timed? ?out/i.test(error.message);
  return {
    engine,
    checkedAt: new Date().toISOString(),
    windows: [],
    source,
    status: auth
      ? "login-required"
      : unsupported || timeout
        ? "unavailable"
        : "error",
    summary: auth
      ? t("usage.signIn")
      : unsupported
        ? t("usage.unsupported")
        : timeout
          ? t("usage.noReply")
          : t("usage.failed"),
  };
}
function percentWindow(
  name: string,
  usedPercent: number,
  resetsAt: unknown,
): UsageWindow {
  return {
    name,
    usedPercent,
    remaining: Math.max(0, 100 - usedPercent),
    limit: 100,
    unit: "%",
    resetsAt: timestamp(resetsAt),
  };
}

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
  const hasBalance =
    credits &&
    !credits.unlimited &&
    credits.balance !== null &&
    credits.balance !== undefined &&
    String(credits.balance).trim() !== "";
  if (!hasBalance) return;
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

export function antigravityUsage(payload: any): AgentUsage {
  const windows: UsageWindow[] = [];
  if (payload.command?.name !== "usage" || payload.num_turns !== 0)
    return usageResult(
      "antigravity",
      [],
      "Antigravity CLI · /usage",
      t("usage.noInferenceFree"),
    );
  for (const group of payload.command.data?.groups || []) {
    for (const bucket of group.buckets || []) {
      const fraction = finiteNumber(bucket.remaining_fraction);
      if (fraction === undefined) continue;
      const remaining = Math.max(0, Math.min(100, fraction * 100));
      windows.push({
        name: `${nonEmptyText(group.name) || "Antigravity"} · ${nonEmptyText(bucket.name) || t("usage.limit")}`,
        usedPercent: 100 - remaining,
        remaining,
        limit: 100,
        unit: "%",
        resetsAt: timestamp(bucket.reset_time),
      });
    }
  }
  return usageResult("antigravity", windows, t("usage.sourceAntigravity"));
}
export function cursorUsage(
  period: any,
  team?: any,
  userId?: number,
): AgentUsage {
  const windows: UsageWindow[] = [];
  const addDollarWindow = (
    name: string,
    usedCents: number | undefined,
    limitCents: number,
    endMillisecondsText: unknown,
  ) => {
    if (!(limitCents > 0) || usedCents === undefined || usedCents < 0) return;
    windows.push({
      name,
      usedPercent: (usedCents / limitCents) * 100,
      remaining: Math.max(0, Math.round(limitCents - usedCents)) / 100,
      limit: limitCents / 100,
      unit: "US$",
      resetsAt: timestamp(Number(endMillisecondsText) / 1000 || undefined),
    });
  };
  const plan = period?.planUsage;
  const included = finiteNumber(plan?.limit);
  const remaining = finiteNumber(plan?.remaining);
  if (included)
    addDollarWindow(
      t("usage.cursorPlan"),
      finiteNumber(plan.totalSpend) ??
        (remaining !== undefined && remaining >= 0
          ? included - remaining
          : undefined),
      included,
      period.billingCycleEnd,
    );
  const percent = finiteNumber(plan?.totalPercentUsed);
  if (!windows.length && percent !== undefined && percent >= 0)
    windows.push(
      percentWindow(
        t("usage.cursorPlan"),
        percent,
        Number(period.billingCycleEnd) / 1000 || undefined,
      ),
    );
  const memberSpend =
    userId != null &&
    Array.isArray(team?.teamMemberSpend) &&
    team.teamMemberSpend.find((member: any) => member.userId === userId);
  const monthlyLimitDollars = finiteNumber(
    memberSpend?.effectivePerUserLimitDollars,
  );
  if (monthlyLimitDollars)
    addDollarWindow(
      t("usage.cursorMember"),
      finiteNumber(memberSpend.overallSpendCents),
      monthlyLimitDollars * 100,
      team.nextCycleStart,
    );
  return usageResult("cursor", windows, t("usage.sourceCursor"));
}

export function openCodeUsage(payload: any): AgentUsage {
  const input = finiteNumber(payload?.tokens?.input);
  const output = finiteNumber(payload?.tokens?.output);
  const reasoning = finiteNumber(payload?.tokens?.reasoning) ?? 0;
  const cacheRead = finiteNumber(payload?.tokens?.cache?.read) ?? 0;
  const cacheWrite = finiteNumber(payload?.tokens?.cache?.write) ?? 0;
  const cost = finiteNumber(payload?.cost);
  if (input === undefined || output === undefined || cost === undefined)
    throw new Error(t("usage.failed"));
  const total = input + output + reasoning + cacheRead + cacheWrite;
  return {
    engine: "opencode",
    status: "available",
    checkedAt: new Date().toISOString(),
    windows: [],
    source: t("usage.sourceOpenCode"),
    summary: t("usage.openCodeSummary", {
      tokens: formatCompactNumber(total),
      input: formatCompactNumber(input),
      output: formatCompactNumber(output),
      reasoning: formatCompactNumber(reasoning),
      cache: formatCompactNumber(cacheRead + cacheWrite),
      cost: formatUsd(cost),
    }),
  };
}
