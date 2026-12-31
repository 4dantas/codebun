import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { requiresAuthentication } from "./authentication";
import type { AgentUsage, EngineAdapter, EngineId } from "../domain/types";
import { engines, errorMessage, isAccountEngine } from "../domain/types";

const builtinEngineOrder = (engine: EngineId) =>
  (engines as readonly EngineId[]).indexOf(engine);

const usageReadTimeoutMs = 30_000;
const highUsePercent = 80;
const exhaustedPercent = 100;

export interface UsageBoardHost {
  principal: () => Actor;
  workspacePath: () => string;
  notify: () => void;
}

export class AgentUsageBoard {
  reports: AgentUsage[] = [];
  loading = false;
  readonly capacity = new Map<EngineId, { bucket: string; label: string }>();
  private pendingRefresh?: Promise<AgentUsage[]>;
  private refreshedAt = 0;

  constructor(
    private readonly adapters: Record<EngineId, EngineAdapter>,
    private readonly host: UsageBoardHost,
  ) {}

  isOlderThan(ageMs: number) {
    return Date.now() - this.refreshedAt >= ageMs;
  }

  rememberReportedCapacity() {
    for (const report of this.reports) this.rememberCapacity(report);
  }

  refresh(quiet = false): Promise<AgentUsage[]> {
    if (this.pendingRefresh) return this.pendingRefresh;
    const cwd = this.host.workspacePath();
    this.rememberReportedCapacity();
    this.refreshedAt = Date.now();
    this.loading = true;
    if (!quiet) this.reports = [];
    this.host.notify();
    const request = Promise.all(
      [...engines, ...Object.keys(this.adapters).filter(isAccountEngine)].map(async (engine) => {
        const report = await this.readReport(engine, cwd);
        this.publish(report);
        return report;
      }),
    ).finally(() => {
      this.loading = false;
      this.pendingRefresh = undefined;
      this.host.notify();
    });
    this.pendingRefresh = request;
    return request;
  }

  private publish(report: AgentUsage) {
    this.rememberCapacity(report);
    this.reports = [
      ...this.reports.filter((other) => other.engine !== report.engine),
      report,
    ].sort((a, b) => builtinEngineOrder(a.engine) - builtinEngineOrder(b.engine));
    this.host.notify();
  }

  private async readReport(engine: EngineId, cwd: string): Promise<AgentUsage> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reader = this.usageReader(engine, cwd);
      if (!reader) return await this.probeReport(engine);
      return await Promise.race([
        reader(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(t("core.usageTimeout"))),
            usageReadTimeoutMs,
          );
        }),
      ]);
    } catch (error) {
      return {
        engine,
        checkedAt: new Date().toISOString(),
        status: requiresAuthentication(error, engine) ? "login-required" : "error",
        windows: [],
        summary: errorMessage(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private usageReader(engine: EngineId, cwd: string) {
    const adapter = this.adapters[engine];
    const principal = this.host.principal();
    if (principal.engine === engine && principal.session?.readUsage)
      return () => this.host.principal().session!.readUsage!();
    return adapter.readUsage ? () => adapter.readUsage!(cwd) : undefined;
  }

  private async probeReport(engine: EngineId): Promise<AgentUsage> {
    const probe = await this.adapters[engine].probe();
    return {
      engine,
      checkedAt: new Date().toISOString(),
      status: probe.authenticated === false ? "login-required" : "unavailable",
      windows: [],
      summary:
        probe.error ||
        (probe.available
          ? t("core.usageNotOffered")
          : t("core.agentNotInstalled")),
    };
  }

  private rememberCapacity(report: AgentUsage) {
    const { usedPercent, resetsAt } = busiestWindow(report);
    const bucket = capacityBucket(report.status, usedPercent);
    if (this.capacity.get(report.engine)?.bucket === bucket) return;
    this.capacity.set(report.engine, {
      bucket,
      label:
        bucket === "exhausted" && resetsAt
          ? `${bucket} (resets ${resetsAt})`
          : bucket,
    });
  }
}

function windowUsedPercent(window: AgentUsage["windows"][number]) {
  if (window.usedPercent !== undefined) return window.usedPercent;
  const { limit, remaining } = window;
  const isMeasurable = isFiniteAmount(limit) && limit > 0 && isFiniteAmount(remaining);
  return isMeasurable ? (1 - remaining / limit) * 100 : NaN;
}

const isFiniteAmount = (amount: number | undefined): amount is number =>
  amount !== undefined && Number.isFinite(amount);

function busiestWindow(report: AgentUsage) {
  let usedPercent = -Infinity;
  let resetsAt: string | undefined;
  for (const window of report.windows) {
    const used = windowUsedPercent(window);
    if (Number.isFinite(used) && used > usedPercent) {
      usedPercent = used;
      resetsAt = window.resetsAt;
    }
  }
  return { usedPercent, resetsAt };
}

function capacityBucket(status: AgentUsage["status"], usedPercent: number) {
  if (status === "login-required") return "needs login";
  if (status !== "available" || usedPercent === -Infinity) return "";
  if (usedPercent >= exhaustedPercent) return "exhausted";
  return usedPercent >= highUsePercent ? "high use" : "ok";
}
