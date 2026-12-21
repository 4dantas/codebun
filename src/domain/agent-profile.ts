import type { Capabilities, EngineId } from "./types";

export type AdapterCapabilities = Partial<Capabilities>;

export interface AgentSkillItem {
  name: string;
  description?: string;
  path?: string;
  scope?: "workspace" | "user" | "native";
  trigger: string;
}

export type AgentIcon =
  "zap" | "layers" | "brain" | "shield" | "terminal" | "plug";

export interface AgentParticularity {
  id: string;
  icon: AgentIcon;
  title: { pt: string; en: string; es?: string; fr?: string; de?: string };
  description: { pt: string; en: string; es?: string; fr?: string; de?: string };
  badge?: string;
  actionText?: string;
  command?: string;
}

export interface AgentSessionResources {
  engine: EngineId;
  capabilities: AdapterCapabilities;
  skills: AgentSkillItem[];
  commands: { name: string; description?: string; native?: boolean }[];
  instructions: { name: string; path: string; scope?: "workspace" | "user" }[];
  mcp: {
    name: string;
    detail?: string;
    scope?: "workspace" | "user" | "native";
  }[];
  agents: {
    name: string;
    description?: string;
    path?: string;
    scope?: "workspace" | "user" | "native";
  }[];
  particularities: AgentParticularity[];
}
