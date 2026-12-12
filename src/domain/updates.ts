import type { EngineId } from "./types";

export interface AgentUpdate {
  engine: EngineId;
  current: string;
  latest: string;
}

export interface AppUpdate {
  current: string;
  latest: string;
  url: string;
}
