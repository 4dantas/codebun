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
}

export interface ManagedSkill {
  name: string;
  description?: string;
  enabled: boolean;
  source: string;
  path: string;
  installedAt: string;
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
