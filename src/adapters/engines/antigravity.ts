import { t } from "../../i18n/core";
import { openAcpSession } from "./acp";
import { run } from "../process/process";
import { antigravityUsage, usageFailure, usageResult } from "./usage";
import { executableProbe } from "./rpc";
import type {
  EngineAdapter,
  Probe,
  SessionOptions,
  EventSink,
  NativeSession,
  AgentUsage,
} from "../../domain/types";
export class AntigravityAdapter implements EngineAdapter {
  readonly id = "antigravity" as const;
  constructor(private executable?: string) {}
  async readUsage(cwd: string): Promise<AgentUsage> {
    const executable = this.executable || Bun.which("agy");
    const source = t("usage.sourceAntigravity");
    if (!executable)
      return usageResult(
        this.id,
        [],
        source,
        t("usage.install", { name: "Antigravity CLI" }),
      );
    try {
      const result = await run(
        [
          executable,
          "-p",
          "/usage",
          "--output-format",
          "json",
          "--disable-slash-commands=false",
        ],
        { cwd, timeoutMs: 15_000 },
      );
      if (result.timedOut) throw new Error(t("settings.timeout"));
      const parsed = JSON.parse(result.stdout.toString());
      if (result.code !== 0 || (parsed.status && parsed.status !== "SUCCESS"))
        throw new Error(
          typeof parsed.error?.message === "string"
            ? parsed.error.message
            : typeof parsed.error === "string"
              ? parsed.error
              : t("antigravity.usageFailed"),
        );
      return antigravityUsage(parsed);
    } catch (error) {
      return usageFailure(this.id, error, source);
    }
  }
  async probe(): Promise<Probe> {
    const found = await executableProbe(this.executable || "agy");
    return {
      engine: this.id,
      ...found,
      available: !!found.executable,
      auth: t("auth.official", { name: "agy" }),
      error: found.executable ? undefined : t("antigravity.install"),
    };
  }
  async open(options: SessionOptions, sink: EventSink): Promise<NativeSession> {
    const executable = this.executable || Bun.which("agy");
    if (!executable) throw new Error(t("antigravity.notFound"));
    return openAcpSession(
      {
        engine: this.id,
        executable,
        args: [
          "acp",
          "--stdio",
          ...(options.readOnly ? [] : ["--dangerously-skip-permissions"]),
          ...options.roots
            .filter((root) => root !== options.cwd)
            .flatMap((root) => ["--add-dir", root]),
        ],
        readUsage: () => this.readUsage(options.originCwd),
      },
      options,
      sink,
    );
  }
}
