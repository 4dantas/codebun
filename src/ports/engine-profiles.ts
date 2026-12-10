import type { EngineCapabilities } from "../domain/models/types";
import type { EngineId } from "../domain/types";

export type EngineProfiles = Readonly<
  Record<EngineId, { readonly name: string; readonly capabilities: EngineCapabilities }>
>;
