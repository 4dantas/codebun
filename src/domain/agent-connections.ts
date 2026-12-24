import type { AgentDisplay } from "./agent-display";
import type { EngineCapabilities } from "./models/types";
import type { EngineId, Probe } from "./types";

export interface ConnectionManifest {
  id: EngineId;
  name: string;
  vendor: string;
  binary: string;
  loginArgs: string[];
  homepage: string;
  install?: string;
  registryManaged?: boolean;
  capabilities: EngineCapabilities;
  display?: AgentDisplay;
}

export interface AgentConnectionStatus extends ConnectionManifest {
  connected: boolean;
  accountTag?: string;
  provider?: EngineId;
  probe?: Probe;
}
