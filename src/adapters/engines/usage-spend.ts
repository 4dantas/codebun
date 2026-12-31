import { t } from "../../i18n/core";
import { formatCompactNumber, formatUsd } from "../../presentation/format";
import type { AgentUsage, UsageWindow } from "../../domain/types";
import { nonEmptyText } from "./model-settings";
import {
  finiteNumber,
  percentWindow,
  timestamp,
  usageResult,
} from "./usage-report";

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
