import { t } from "../../i18n/core";
import { nativeAuthenticationError } from "./native-authentication";
import type { AgentUsage, EngineId, UsageWindow } from "../../domain/types";
import { NativeRpcError } from "./rpc";

export const finiteNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
export function timestamp(value: unknown) {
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
export function percentWindow(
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
