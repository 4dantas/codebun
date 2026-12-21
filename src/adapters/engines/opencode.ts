import type { AgentUsage, EngineAdapter, EventSink, ModelOption, Probe, SessionOptions } from "../../domain/types";
import { t } from "../../i18n/core";
import { run } from "../process/process";
import { openAcpSession } from "./acp";
import { executableProbe } from "./rpc";
import { openCodeUsage, usageFailure, usageResult } from "./usage";

const modelDiscoveryTimeoutMs = 15000;
const usageTimeoutMs = 15000;

export class OpenCodeAdapter implements EngineAdapter {
  readonly id = "opencode";

  constructor(private readonly command = "opencode") {}

  async readUsage(cwd: string): Promise<AgentUsage> {
    const executable = Bun.which(this.command);
    const source = t("usage.sourceOpenCode");
    if (!executable)
      return usageResult(this.id, [], source, t("usage.install", { name: "OpenCode CLI" }));
    try {
      const result = await run([executable, "stats", "--json"], { cwd, timeoutMs: usageTimeoutMs });
      if (result.timedOut) throw new Error(t("settings.timeout"));
      if (result.code !== 0) throw new Error(result.stderr.trim() || t("usage.failed"));
      return openCodeUsage(JSON.parse(result.stdout.toString()));
    } catch (error) {
      return usageFailure(this.id, error, source);
    }
  }

  async probe(): Promise<Probe> {
    const found = await executableProbe(this.command);
    return {
      engine: this.id,
      ...found,
      available: !!found.executable,
      auth: t("auth.official", { name: "opencode" }),
      error: found.executable ? undefined : t("opencode.install"),
    };
  }

  async seedModels(cwd: string): Promise<ModelOption[]> {
    const executable = Bun.which(this.command);
    if (!executable) return [];
    const listing = await run([executable, "models", "--standalone"], { cwd, timeoutMs: modelDiscoveryTimeoutMs });
    if (listing.code !== 0 || listing.timedOut) return [];
    const models = listing.stdout.toString().split(/\r?\n/).map(line => line.trim())
      .filter(line => /^[^\s/]+\/\S+$/.test(line));
    return [...new Set(models)].map(model => ({ id: model, name: model, efforts: [] }));
  }

  async open(options: SessionOptions, sink: EventSink) {
    const executable = Bun.which(this.command);
    if (!executable) throw new Error(t("opencode.install"));
    return openAcpSession({
      engine: this.id,
      executable,
      args: ["acp"],
      defaultMode: "build",
    }, options, sink);
  }
}
