import { existsSync } from "node:fs";
import { t } from "../../../i18n/core";
import type { InstalledRegistryAgent } from "../../../domain/agent-registry";
import type {
  EngineAdapter,
  EventSink,
  NativeSession,
  Probe,
  RegistryEngineId,
  SessionOptions,
} from "../../../domain/types";
import { openAcpSession } from "../acp";

export class RegistryAgentAdapter implements EngineAdapter {
  readonly id: RegistryEngineId;

  constructor(readonly installed: InstalledRegistryAgent) {
    this.id = installed.engine;
  }

  private executable() {
    const { command } = this.installed;
    return this.installed.distribution === "binary"
      ? existsSync(command)
        ? command
        : undefined
      : (Bun.which(command) ?? undefined);
  }

  async probe(): Promise<Probe> {
    const executable = this.executable();
    const { name, version, command } = this.installed;
    return {
      engine: this.id,
      ...(executable ? { executable } : {}),
      version,
      available: !!executable,
      auth: t("acp.registryAuth", { name }),
      ...(executable ? {} : { error: t("acp.commandMissing", { name, command }) }),
    };
  }

  async open(options: SessionOptions, sink: EventSink): Promise<NativeSession> {
    const executable = this.executable();
    if (!executable)
      throw new Error(
        t("acp.commandMissing", { name: this.installed.name, command: this.installed.command }),
      );
    return openAcpSession(
      {
        engine: this.id,
        executable,
        args: this.installed.args,
        env: this.installed.env,
      },
      options,
      sink,
    );
  }
}
