import type { EngineId } from "./types";

export interface CuratedMcp {
  id: string;
  name: string;
  description: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
}

export interface ManagedMcp {
  name: string;
  enabled: boolean;
  scope: "global" | "project";
  projectPath?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  installedAt: string;
  disabledProjects?: string[];
  secrets?: { env?: string[]; headers?: string[] };
  oauth?: { clientId?: string; hasClientSecret?: boolean; scopes?: string[] };
}

export type ManagedMcpInput = Omit<ManagedMcp, "installedAt" | "oauth"> & {
  oauth?: NonNullable<ManagedMcp["oauth"]> & { clientSecret?: string | null };
};

export interface ManagedSkill {
  name: string;
  description?: string;
  enabled: boolean;
  source: string;
  path: string;
  installedAt: string;
  disabledProjects?: string[];
}

export type ExternalTargetId = EngineId;

export interface ExternalTargetStatus {
  id: ExternalTargetId;
  name: string;
  configPath: string;
  detected: boolean;
  connected: boolean;
  command?: string;
  error?: string;
}

export interface McpWarning {
  server: string;
  message: string;
}

export type McpSignIn = "none" | "signed-in" | "needs-sign-in";

export interface McpRegistryTestResult {
  ok: boolean;
  tools: Array<{ name: string; description?: string }>;
  error?: string;
  missingVariables?: string[];
  needsSignIn?: boolean;
}

export interface DiscoveredMcp {
  name: string;
  agents: string[];
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  blankedKeys: string[];
  unsupported?: string;
  alreadyAdded: boolean;
}
