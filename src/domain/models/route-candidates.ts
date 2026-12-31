import type { EngineId } from "../types";
import { modelFamily } from "./family";
import type { EngineCapabilities, ProfiledModel, RouteRequest, Tier } from "./types";

export interface RouteCandidate {
  engine: EngineId;
  models: ProfiledModel[];
  capabilities: EngineCapabilities;
  capacity?: string;
  preferred?: boolean;
}
export const tierRank: Record<Tier, number> = {
  fast: 0,
  balanced: 1,
  strong: 2,
};
export type RankedRouteCandidate = {
  candidate: RouteCandidate;
  profiledModel?: ProfiledModel;
  architectureFallback?: boolean;
};

export function choiceTierRank({ profiledModel }: RankedRouteCandidate) {
  return tierRank[profiledModel?.profile?.tier ?? "fast"];
}

export function isAvoidedFamily(
  request: RouteRequest,
  { profiledModel }: RankedRouteCandidate,
) {
  return (
    profiledModel &&
    request.avoidFamilies?.includes(modelFamily(profiledModel.model.id))
  );
}
