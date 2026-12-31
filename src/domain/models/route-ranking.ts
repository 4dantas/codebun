import { providerEngine, type EngineId } from "../types";
import { versionBeforeRegression } from "./evidence";
import { compareVersions, modelFamily, modelVersion } from "./family";
import {
  choiceTierRank,
  isAvoidedFamily,
  tierRank,
  type RankedRouteCandidate,
  type RouteCandidate,
} from "./route-candidates";
import type { ProfiledModel, RouteRequest, Tier } from "./types";

const capacityRank = (bucket?: string) =>
  bucket === "ok"
    ? 0
    : bucket === "high use"
      ? 1
      : bucket === "exhausted"
        ? 3
        : 2;
const listPrice = (profiledModel?: ProfiledModel) => {
  const price = profiledModel?.profile?.facts.price;
  return price ? price.input + price.output : Infinity;
};

function variantRank(id: string, tier: Tier): number {
  const effort = id.match(
    /-(none|minimal|extra-low|xlow|low|medium|extra-high|high|xhigh|max)(?:-(?:fast|thinking))?$/,
  )?.[1];
  if (!effort) return /-(fast|thinking)$/.test(id) ? 1 : 0;
  const rank = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ].indexOf(
    effort === "extra-high"
      ? "xhigh"
      : effort === "extra-low" || effort === "xlow"
        ? "minimal"
        : effort,
  );
  const target = tier === "strong" ? 4 : 3;
  return (
    10 +
    Math.abs(rank - target) * 4 +
    (rank > target ? 1 : 0) +
    (/-(fast|thinking)$/.test(id) ? 1 : 0)
  );
}

export function choicesForEngine(
  candidate: RouteCandidate,
  request: RouteRequest,
  tier: Tier,
): RankedRouteCandidate[] {
  if (request.task === "image" && !candidate.capabilities.imageGeneration)
    return [];
  const families = new Map<string, ProfiledModel>();
  for (const profiledModel of routableVersions(candidate, request)) {
    const family = modelFamily(profiledModel.model.id),
      previous = families.get(family);
    if (
      !previous ||
      variantRank(profiledModel.model.id, tier) <
        variantRank(previous.model.id, tier)
    )
      families.set(family, profiledModel);
  }
  if (request.task === "image" && !families.size) return [{ candidate }];
  return [...families.values()].map((profiledModel) => ({
    candidate,
    profiledModel,
    architectureFallback:
      request.task === "architecture" &&
      !profiledModel.profile!.goodAt.includes("architecture"),
  }));
}

function routableVersions(
  candidate: RouteCandidate,
  request: RouteRequest,
): ProfiledModel[] {
  const routable = (models: ProfiledModel[]) =>
    models.filter((model) =>
      canRouteModel(model, candidate.engine, request.task),
    );
  const newest = routable(candidate.models);
  if (request.learning !== "on") return newest;
  return newest.flatMap((profiledModel) => {
    const { id } = profiledModel.model;
    const betterVersion = versionBeforeRegression(
      request.stats,
      candidate.engine,
      id,
    );
    if (betterVersion === undefined) return [profiledModel];
    const previous = routable(
      candidate.models
        .filter(
          ({ model }) =>
            modelFamily(model.id) === modelFamily(id) &&
            compareVersions(modelVersion(model.id), betterVersion) === 0,
        )
        .map((model) => ({ ...model, newest: true })),
    );
    return previous.length ? previous : [profiledModel];
  });
}

function isUsableProfile(profiledModel: ProfiledModel, engine: EngineId) {
  const profile = profiledModel.profile;
  if (!profiledModel.newest || profiledModel.engine !== engine) return false;
  return profile?.status === "verified" && (!profile.engines || profile.engines.includes(providerEngine(engine)));
}

const architectureSubstitutes: RouteRequest["task"][] = ["debug", "research", "review"];

function canRouteModel(
  profiledModel: ProfiledModel,
  engine: EngineId,
  requestedTask: RouteRequest["task"],
) {
  if (!isUsableProfile(profiledModel, engine)) return false;
  const profile = profiledModel.profile!;
  if (requestedTask === "image" || profile.goodAt.includes(requestedTask)) return true;
  return (
    requestedTask === "architecture" &&
    profile.tier === "strong" &&
    profile.goodAt.some((task) => architectureSubstitutes.includes(task))
  );
}

function preferAny(
  choices: RankedRouteCandidate[],
  isPreferred: (choice: RankedRouteCandidate) => unknown,
) {
  const preferred = choices.filter(isPreferred);
  return preferred.length ? preferred : choices;
}

function isSuperseded(
  { profiledModel }: RankedRouteCandidate,
  choices: RankedRouteCandidate[],
) {
  return (
    !!profiledModel &&
    choices.some(({ profiledModel: other }) => other && isLaterSibling(other, profiledModel))
  );
}

function isLaterSibling(other: ProfiledModel, profiledModel: ProfiledModel) {
  return (
    modelFamily(other.model.id) === modelFamily(profiledModel.model.id) &&
    compareVersions(modelVersion(other.model.id), modelVersion(profiledModel.model.id)) > 0
  );
}

export function rankCandidates(
  request: RouteRequest,
  choices: RankedRouteCandidate[],
  tier: Tier,
  maximumTier?: Tier,
) {
  choices = preferAny(
    choices,
    ({ candidate }) =>
      candidate.capacity !== "exhausted" &&
      candidate.capacity !== "needs login",
  );
  choices = preferAny(choices, ({ candidate }) => !request.avoid?.includes(candidate.engine));
  choices = preferAny(choices, (choice) => !isAvoidedFamily(request, choice));
  if (request.task === "architecture")
    choices = preferAny(choices, (choice) => !choice.architectureFallback);
  choices = choices.filter((choice) => !isSuperseded(choice, choices));
  if (maximumTier)
    choices = preferAny(choices, (choice) => choiceTierRank(choice) <= tierRank[maximumTier]);
  return choices.sort((a, b) => compareTierFit(a, b, tier) || compareAppeal(a, b));
}

function compareTierFit(a: RankedRouteCandidate, b: RankedRouteCandidate, tier: Tier) {
  const distance = (choice: RankedRouteCandidate) => Math.abs(choiceTierRank(choice) - tierRank[tier]);
  return distance(a) - distance(b) || choiceTierRank(b) - choiceTierRank(a);
}

function compareAppeal(a: RankedRouteCandidate, b: RankedRouteCandidate) {
  return (
    listPrice(a.profiledModel) - listPrice(b.profiledModel) ||
    capacityRank(a.candidate.capacity) - capacityRank(b.candidate.capacity) ||
    Number(!!b.candidate.preferred) - Number(!!a.candidate.preferred)
  );
}
