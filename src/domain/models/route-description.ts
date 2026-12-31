import type { DeliveryEvidence } from "./evidence";
import { compareVersions, isNumericVersion, modelVersion } from "./family";
import { isAvoidedFamily, type RankedRouteCandidate } from "./route-candidates";
import type { ProfiledModel, RouteChoice, RouteRequest, Tier } from "./types";

const tierEffort: Record<Tier, string> = {
  fast: "low",
  balanced: "medium",
  strong: "high",
};
const describeEvidence = ({
  acceptance,
  count,
  costPerAccepted,
}: DeliveryEvidence) =>
  `accepted ${Math.round(100 * acceptance)}% of ${Math.round(count)}${costPerAccepted === undefined ? "" : `, about $${costPerAccepted.toFixed(2)} per accepted delivery`}`;

interface RouteSelection {
  tier: Tier;
  capped: Tier | undefined;
  choice: RankedRouteCandidate;
  evidence?: DeliveryEvidence;
}

function isPreviousVersion(profiledModel: ProfiledModel) {
  const version = modelVersion(profiledModel.model.id);
  const checked = profiledModel.profile?.checkedVersion;
  if (!version || !checked) return false;
  return isNumericVersion(version) && isNumericVersion(checked) && compareVersions(version, checked) < 0;
}

function chooseEffort(request: RouteRequest, profiledModel?: ProfiledModel) {
  if (!profiledModel) return request.effort;
  const { profile, model } = profiledModel;
  return [request.effort, profile && tierEffort[profile.tier]].find(
    (value) => value && model.efforts?.includes(value),
  );
}

function describeModel(tier: Tier, profiledModel?: ProfiledModel) {
  const profile = profiledModel?.profile;
  if (!profile) return "engine default model; no verified profile";
  return `${profile.family} (${profile.tier}${profile.tier === tier ? "" : `; closest to ${tier}`})`;
}

function profileNotes({ profiledModel }: RankedRouteCandidate) {
  if (!profiledModel?.profile) return [];
  return [
    `${isPreviousVersion(profiledModel) ? "previous version" : "newest version"}${profiledModel.inherited ? ", inherited profile" : ""}`,
  ];
}

function availabilityNotes(request: RouteRequest, choice: RankedRouteCandidate) {
  const { capacity, engine, preferred } = choice.candidate;
  const notes = [`capacity ${capacity || "unknown"}`];
  if (capacity === "exhausted" || capacity === "needs login")
    notes.push("no available alternative");
  if (preferred) notes.push("preferred engine");
  if (request.avoid?.includes(engine)) notes.push("no alternative to avoided engine");
  if (isAvoidedFamily(request, choice)) notes.push("no alternative to avoided model family");
  return notes;
}

function routeReason(
  request: RouteRequest,
  { tier, capped, choice, evidence }: RouteSelection,
  effort: string | undefined,
) {
  const reason = [`${request.task}: ${describeModel(tier, choice.profiledModel)}`];
  if (capped) reason.push(`tier ${capped} capped to ${tier} for ${request.task}`);
  if (effort) reason.push(`effort ${effort}`);
  reason.push(...profileNotes(choice));
  if (request.task === "image") reason.push("engine image generation capability");
  if (choice.architectureFallback)
    reason.push("architecture fallback: strong model with debug, research or review");
  if (evidence) reason.push(describeEvidence(evidence));
  reason.push(...availabilityNotes(request, choice));
  return `${reason.join("; ")}.`;
}

export function describeRoute(
  request: RouteRequest,
  selection: RouteSelection,
): RouteChoice {
  const { capped, choice } = selection;
  const { candidate, profiledModel } = choice;
  const profile = profiledModel?.profile;
  const effort = chooseEffort(request, profiledModel);
  return {
    engine: candidate.engine,
    model:
      profiledModel?.model.id ??
      candidate.models.find((profiledModel) => profiledModel.model.isDefault)
        ?.model.id,
    effort,
    reason: routeReason(request, selection, effort),
    ...(profile && { tier: profile.tier }),
    ...(capped && { capped }),
  };
}
