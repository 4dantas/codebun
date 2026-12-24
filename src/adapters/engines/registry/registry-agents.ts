import { t } from "../../../i18n/core";
import {
  errorMessage,
  isNativeAcpEngine,
  registryEngineId,
  type EngineAdapter,
} from "../../../domain/types";
import {
  matchesRegistrySearch,
  type InstalledRegistryAgent,
  type RegistryAgent,
  type RegistryAgentListing,
  type RegistryCatalogue,
} from "../../../domain/agent-registry";
import { rememberRegistryManifests } from "../manifest";
import { QwenCodeAdapter } from "../qwen-code";
import { KimiCodeAdapter } from "../kimi-code";
import { RegistryAgentAdapter } from "./agent-adapter";
import { acpRegistryUrl, fetchRegistry } from "./catalog";
import { connectorVersion, localConnectors, type ConnectorCandidate } from "./local-connectors";
import {
  RegistryInstallation,
  UnsupportedRegistryPlatformError,
  type RegistryInstallationOptions,
} from "./installation";

function hasRegistryUpdate(candidate: ConnectorCandidate, installed: InstalledRegistryAgent) {
  if (candidate.version === installed.version)
    return !!candidate.local && candidate.local.command !== installed.command;
  if (!isNativeAcpEngine(installed.engine)) return true;
  try {
    return Bun.semver.order(candidate.version, installed.version) > 0;
  } catch {
    return true;
  }
}

export interface RegistryAgentsOptions extends RegistryInstallationOptions {
  registryUrl?: string;
  searchPath?: string;
}

export class RegistryAgents {
  private readonly installation: RegistryInstallation;
  private readonly installing = new Map<string, AbortController>();
  private readonly failures = new Map<string, string>();
  private catalogue: RegistryAgent[] = [];
  private catalogueError?: string;

  constructor(private readonly options: RegistryAgentsOptions = {}) {
    this.installation = new RegistryInstallation(options);
    this.rememberInstalledManifests();
  }

  installed(): InstalledRegistryAgent[] {
    return this.installation.listInstalled().map((agent) => {
      if (!isNativeAcpEngine(agent.engine) || agent.distribution !== "binary" || agent.sha256) return agent;
      const version = connectorVersion(agent.engine, agent.command);
      return version ? { ...agent, version } : agent;
    });
  }

  adapters(): EngineAdapter[] {
    return this.rememberInstalledManifests().map((installed) => {
      if (installed.engine === "acp:qwen-code") return new QwenCodeAdapter(installed);
      if (installed.engine === "acp:kimi-code") return new KimiCodeAdapter(installed);
      return new RegistryAgentAdapter(installed);
    });
  }

  async list(query = ""): Promise<RegistryCatalogue> {
    if (!query.trim() || (!this.catalogue.length && !this.catalogueError))
      this.catalogueError = await this.refreshCatalogue().then(
        () => undefined,
        (failure) => t("acp.registryUnavailable", { error: errorMessage(failure) }),
      );
    const error = this.catalogueError;
    const installed = new Map(this.installed().map((agent) => [agent.id, agent]));
    const candidates = this.candidates();
    const listed = candidates.map((agent) => this.describe(agent, installed.get(agent.id)));
    const orphaned = [...installed.values()]
      .filter((agent) => !candidates.some((entry) => entry.id === agent.id))
      .map((agent) => this.describeInstalled(agent));
    const agents = [...listed, ...orphaned].filter((agent) => matchesRegistrySearch(agent, query));
    return error ? { agents, error } : { agents };
  }

  async install(registryAgentId: string): Promise<InstalledRegistryAgent> {
    const existing = this.installed().find((entry) => entry.id === registryAgentId);
    let agent = this.candidates().find((entry) => entry.id === registryAgentId);
    if (!agent) {
      await this.refreshCatalogue();
      agent = this.catalogue.find((entry) => entry.id === registryAgentId);
    }
    if (!agent) throw new Error(t("acp.registryUnknownAgent", { id: registryAgentId }));
    if (existing && existing.version !== agent.version && !hasRegistryUpdate(agent, existing)) return existing;
    if (this.installing.has(agent.id))
      throw new Error(t("acp.registryInstalling", { name: agent.name }));
    const controller = new AbortController();
    this.installing.set(agent.id, controller);
    this.failures.delete(agent.id);
    try {
      return await this.installation.install(agent, controller.signal);
    } catch (error) {
      const message =
        error instanceof UnsupportedRegistryPlatformError
          ? t("acp.registryUnsupported", { name: agent.name })
          : errorMessage(error);
      if (!controller.signal.aborted) this.failures.set(agent.id, message);
      throw new Error(message);
    } finally {
      this.installing.delete(agent.id);
      this.rememberInstalledManifests();
    }
  }

  cancel(registryAgentId: string) {
    this.installing.get(registryAgentId)?.abort();
  }

  async remove(registryAgentId: string) {
    this.cancel(registryAgentId);
    await this.installation.remove(registryAgentId);
    this.failures.delete(registryAgentId);
    this.rememberInstalledManifests();
  }

  private candidates(): ConnectorCandidate[] {
    if (this.options.registryUrl) return this.catalogue;
    const installed = new Map(this.installed().map((agent) => [agent.id, agent]));
    const local = localConnectors(this.options.searchPath).filter((candidate) => {
      const current = installed.get(candidate.id);
      return !current || (current.distribution === "binary" && !current.sha256);
    });
    return [...local, ...this.catalogue.filter((agent) => !local.some((entry) => entry.id === agent.id))];
  }

  private async refreshCatalogue() {
    this.catalogue = await fetchRegistry(
      this.options.registryUrl ?? acpRegistryUrl,
      this.options.fetch,
    );
  }

  private rememberInstalledManifests() {
    const installed = this.installed();
    rememberRegistryManifests(
      installed.map((agent) => ({
        engine: agent.engine,
        name: agent.name,
        description: agent.description,
        vendor: agent.authors.join(", "),
        command: agent.command,
        args: agent.args,
        homepage: agent.homepage,
        version: agent.version,
      })),
    );
    return installed;
  }

  private describe(agent: ConnectorCandidate, installed?: InstalledRegistryAgent): RegistryAgentListing {
    const launch = this.installation.launchFor(agent);
    const failure = this.failures.get(agent.id);
    return {
      id: agent.id,
      engine: registryEngineId(agent.id),
      name: agent.name,
      version: agent.version,
      description: agent.description,
      authors: agent.authors,
      homepage: agent.website ?? agent.repository ?? "",
      ...(launch ? { distribution: launch.kind } : {}),
      ...(installed ? { installedVersion: installed.version } : {}),
      hasUpdate: !!installed && hasRegistryUpdate(agent, installed),
      isInstalling: this.installing.has(agent.id),
      ...(failure ? { installError: failure } : {}),
    };
  }

  private describeInstalled(installed: InstalledRegistryAgent): RegistryAgentListing {
    return {
      id: installed.id,
      engine: installed.engine,
      name: installed.name,
      version: installed.version,
      description: installed.description,
      authors: installed.authors,
      homepage: installed.homepage,
      distribution: installed.distribution,
      installedVersion: installed.version,
      hasUpdate: false,
      isInstalling: this.installing.has(installed.id),
    };
  }
}
