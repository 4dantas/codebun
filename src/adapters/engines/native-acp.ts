import type { InstalledRegistryAgent } from "../../domain/agent-registry";
import type { EngineAdapter, EventSink, NativeAcpEngineId, Probe, SessionOptions } from "../../domain/types";
import { t } from "../../i18n/core";
import { openAcpSession } from "./acp";
import { inspectAcpModels } from "./acp-inspection";
import { agentManifests } from "./manifest";
import { executableProbe } from "./rpc";
import { connectorVersion } from "./registry/local-connectors";

export abstract class NativeAcpAdapter implements EngineAdapter {
  abstract readonly id: NativeAcpEngineId;
  abstract readonly args: string[];

  constructor(readonly installed?: InstalledRegistryAgent) {}

  private get command() {
    return this.installed?.command ?? agentManifests[this.id].binary;
  }

  private get launchArgs() {
    return this.installed?.args ?? this.args;
  }

  private findExecutable() {
    const executable = Bun.which(this.command);
    if (!executable || (this.installed && this.installed.distribution !== "binary")) return executable;
    return connectorVersion(this.id, executable) === null ? null : executable;
  }

  async probe(): Promise<Probe> {
    const executable = this.findExecutable();
    const name = agentManifests[this.id].name;
    const auth = t("acp.registryAuth", { name });
    const missing = { engine: this.id, available: false, auth, error: t("acp.commandMissing", { name, command: this.command }) };
    if (!executable) return missing;
    const version = this.installed && this.installed.distribution !== "binary"
      ? this.installed.version
      : connectorVersion(this.id, executable) ?? (await executableProbe(executable)).version;
    if (!version || !/\d+\.\d+\.\d+/.test(version)) return missing;
    return { engine: this.id, executable, version, available: true, auth };
  }

  async seedModels() {
    const executable = this.findExecutable();
    if (!executable) return [];
    const models = await inspectAcpModels(executable, this.launchArgs, this.installed?.env).catch(() => undefined);
    return models ?? [];
  }

  async open(options: SessionOptions, sink: EventSink) {
    const executable = this.findExecutable();
    const manifest = agentManifests[this.id];
    if (!executable) throw new Error(t("acp.commandMissing", { name: manifest.name, command: this.command }));
    return openAcpSession({
      engine: this.id,
      executable,
      args: this.launchArgs,
      env: this.installed?.env,
      multiRoot: manifest.staticCapabilities.multiRoot,
    }, options, sink);
  }
}
