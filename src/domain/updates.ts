import type { EngineId } from "./types";

export interface AgentUpdate {
  engine: EngineId;
  current: string;
  latest: string;
}
