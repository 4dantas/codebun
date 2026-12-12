import { t } from "../../../i18n/core";
import {
  errorMessage,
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
import { RegistryAgentAdapter } from "./agent-adapter";
import { acpRegistryUrl, fetchRegistry } from "./catalog";
import {
  RegistryInstallation,
  UnsupportedRegistryPlatformError,
  type RegistryInstallationOptions,
} from "./installation";

export interface RegistryAgentsOptions extends RegistryInstallationOptions {
  registryUrl?: string;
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
    return this.installation.listInstalled();
  }

  adapters(): EngineAdapter[] {
    return this.rememberInstalledManifests().map((installed) => new RegistryAgentAdapter(installed));
  }

  async list(query = ""): Promise<RegistryCatalogue> {
    if (!query.trim() || (!this.catalogue.length && !this.catalogueError))
      this.catalogueError = await this.refreshCatalogue().then(
        () => undefined,
        (failure) => t("acp.registryUnavailable", { error: errorMessage(failure) }),
      );
    const error = this.catalogueError;
    const installed = new Map(this.installed().map((agent) => [agent.id, agent]));
    const listed = this.catalogue.map((agent) => this.describe(agent, installed.get(agent.id)));
    const orphaned = [...installed.values()]
      .filter((agent) => !this.catalogue.some((entry) => entry.id === agent.id))
      .map((agent) => this.describeInstalled(agent));
    const agents = [...listed, ...orphaned].filter((agent) => matchesRegistrySearch(agent, query));
    return error ? { agents, error } : { agents };
  }

  async install(registryAgentId: string): Promise<InstalledRegistryAgent> {
    if (!this.catalogue.some((agent) => agent.id === registryAgentId)) await this.refreshCatalogue();
    const agent = this.catalogue.find((entry) => entry.id === registryAgentId);
    if (!agent) throw new Error(t("acp.registryUnknownAgent", { id: registryAgentId }));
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
        homepage: agent.homepage,
        version: agent.version,
      })),
    );
    return installed;
  }

  private describe(agent: RegistryAgent, installed?: InstalledRegistryAgent): RegistryAgentListing {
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
      hasUpdate: !!installed && installed.version !== agent.version,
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
