import type { EngineId, Mode } from "./types";

export interface LoginConnection {
  engine: EngineId;
  mode: Mode;
  model?: string;
  effort?: string;
  ultracode?: boolean;
  rootId: string;
  allowSavedFallback?: boolean;
}

export interface LoginRequest {
  engine: EngineId;
  message: string;
  connection?: LoginConnection;
}
