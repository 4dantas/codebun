import type { EngineCapabilities } from "../domain/models/types";
import type { EngineId } from "../domain/types";

export interface EngineProfile {
  readonly name: string;
  readonly capabilities: EngineCapabilities;
}

export type EngineProfileLookup = (engine: EngineId) => EngineProfile;
