import { t } from "../../i18n/core";
import { describeCodexItem } from "./tool-activity";

export function toolEvent(method: string, item: any) {
  const activity = describeCodexItem(item);
  if (!activity) return;
  const exitedWithError =
    typeof item.exitCode === "number" && item.exitCode !== 0;
  return {
    type: "tool" as const,
    id: item.id || "native",
    ...activity,
    state: exitedWithError ? "failed" : item.status || method.split("/")[1]!,
    detail:
      item.aggregatedOutput ||
      item.output ||
      item.error?.message ||
      (exitedWithError ? `exit ${item.exitCode}` : undefined),
  };
}

export function usageEvent(params: any) {
  const totals = params.tokenUsage?.total || params.tokenUsage?.last || {};
  const last = params.tokenUsage?.last;
  return {
    type: "usage" as const,
    usage: {
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cachedInputTokens,
      cumulative: !!params.tokenUsage?.total,
      source: params.tokenUsage?.total
        ? ("cumulative" as const)
        : ("measured" as const),
      contextTokens: last
        ? last.inputTokens + (last.outputTokens || 0)
        : undefined,
      contextWindow: params.tokenUsage?.modelContextWindow ?? undefined,
    },
  };
}

export function noticeText(method: string, params: any) {
  if (method === "error" && params.willRetry)
    return t("adapter.retrying", {
      name: "Codex",
      error: params.error?.message || "",
    });
  if (method === "warning" && params.message) return `Codex: ${params.message}`;
  if (method === "model/rerouted")
    return t("adapter.rerouted", {
      name: "Codex",
      from: params.fromModel,
      to: params.toModel,
    });
}

export function savedImagePath(item: any): string | undefined {
  if (item?.type !== "imageGeneration" || item.status !== "completed") return;
  const path = item.savedPath;
  return typeof path === "string" && path.startsWith("/") ? path : undefined;
}
