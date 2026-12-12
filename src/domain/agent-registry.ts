import type { RegistryEngineId } from "./types";

export type RegistryDistributionKind = "binary" | "npx" | "uvx";

export interface RegistryBinaryTarget {
  archive: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
  sha256?: string;
}

export interface RegistryPackageRunner {
  package: string;
  args: string[];
  env: Record<string, string>;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  authors: string[];
  license?: string;
  repository?: string;
  website?: string;
  icon?: string;
  distribution: {
    binary?: Record<string, RegistryBinaryTarget>;
    npx?: RegistryPackageRunner;
    uvx?: RegistryPackageRunner;
  };
}

export interface InstalledRegistryAgent {
  id: string;
  engine: RegistryEngineId;
  name: string;
  version: string;
  description: string;
  authors: string[];
  homepage: string;
  distribution: RegistryDistributionKind;
  command: string;
  args: string[];
  env: Record<string, string>;
  sha256?: string;
  installedAt: string;
}

export interface RegistryAgentListing {
  id: string;
  engine: RegistryEngineId;
  name: string;
  version: string;
  description: string;
  authors: string[];
  homepage: string;
  distribution?: RegistryDistributionKind;
  installedVersion?: string;
  hasUpdate: boolean;
  isInstalling: boolean;
  installError?: string;
}

export interface RegistryCatalogue {
  agents: RegistryAgentListing[];
  error?: string;
}

export function matchesRegistrySearch(agent: RegistryAgentListing, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = [agent.name, agent.description, agent.version, agent.id, ...agent.authors]
    .join("\n")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}
