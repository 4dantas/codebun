import type { EngineId, Message, ModelOption } from "../../../src/domain/types";

export interface BtwState {
  id: string;
  state: "connecting" | "thinking" | "idle";
  engine: EngineId;
  model?: string;
  models: ModelOption[];
  rows: Message[];
  error?: string;
}
