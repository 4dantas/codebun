import { providerEngine, type EngineId } from "../types";
import {
  compareDeliveries,
  deliveryEvidence,
  isBetterDelivery,
  versionBeforeRegression,
  type DeliveryEvidence,
} from "./evidence";
import {
  compareVersions,
  isNumericVersion,
  modelFamily,
  modelVersion,
} from "./family";
import {
  type EngineCapabilities,
  type ProfiledModel,
  type RouteChoice,
  type RouteRequest,
  type Tier,
} from "./types";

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
const tierCaps: Partial<Record<RouteRequest["task"], Tier>> = {
  quick: "balanced",
  docs: "balanced",
};
const capacityRank = (bucket?: string) =>
  bucket === "ok"
    ? 0
    : bucket === "high use"
      ? 1
      : bucket === "exhausted"
        ? 3
        : 2;
const defaultTier = (task: RouteRequest["task"]): Tier =>
  task === "quick"
    ? "fast"
    : task === "debug" || task === "architecture"
      ? "strong"
      : "balanced";
const tierEffort: Record<Tier, string> = {
  fast: "low",
  balanced: "medium",
  strong: "high",
};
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

type RankedRouteCandidate = {
  candidate: RouteCandidate;
  profiledModel?: ProfiledModel;
  architectureFallback?: boolean;
};

function choiceTierRank({ profiledModel }: RankedRouteCandidate) {
  return tierRank[profiledModel?.profile?.tier ?? "fast"];
}

function isAvoidedFamily(
  request: RouteRequest,
  { profiledModel }: RankedRouteCandidate,
) {
  return (
    profiledModel &&
    request.avoidFamilies?.includes(modelFamily(profiledModel.model.id))
  );
}

export function selectRoute(
  request: RouteRequest,
  candidates: RouteCandidate[],
): RouteChoice | undefined {
  if (request.learning === "shadow")
    return selectObservedRoute(request, candidates);
  const maximumTier = tierCaps[request.task];
  const capped =
    maximumTier &&
    request.tier &&
    tierRank[request.tier] > tierRank[maximumTier]
      ? request.tier
      : undefined;
  const tier =
    request.task === "image"
      ? "strong"
      : ((capped && maximumTier) ?? request.tier ?? defaultTier(request.task));
  const choices = rankCandidates(
    request,
    candidates.flatMap((candidate) =>
      choicesForEngine(candidate, request, tier),
    ),
    tier,
    maximumTier,
  );
  return chooseRoute(request, choices, tier, capped);
}

function selectObservedRoute(
  request: RouteRequest,
  candidates: RouteCandidate[],
): RouteChoice | undefined {
  const route = selectRoute({ ...request, learning: "off" }, candidates);
  const learned = selectRoute({ ...request, learning: "on" }, candidates);
  if (
    !route ||
    !learned ||
    (route.engine === learned.engine && route.model === learned.model)
  )
    return route;
  const { engine, model, reason } = learned;
  return { ...route, shadow: { engine, model, reason } };
}

function choicesForEngine(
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

function canRouteModel(
  profiledModel: ProfiledModel,
  engine: EngineId,
  requestedTask: RouteRequest["task"],
) {
  const profile = profiledModel.profile;
  if (
    !profiledModel.newest ||
    profiledModel.engine !== engine ||
    !profile ||
    profile.status !== "verified" ||
    (profile.engines && !profile.engines.includes(providerEngine(engine)))
  )
    return false;
  const architectureFallback =
    requestedTask === "architecture" &&
    profile.tier === "strong" &&
    profile.goodAt.some(
      (task) => task === "debug" || task === "research" || task === "review",
    );
  return (
    requestedTask === "image" ||
    profile.goodAt.includes(requestedTask) ||
    architectureFallback
  );
}

function rankCandidates(
  request: RouteRequest,
  choices: RankedRouteCandidate[],
  tier: Tier,
  maximumTier?: Tier,
) {
  const available = choices.filter(
    ({ candidate }) =>
      candidate.capacity !== "exhausted" &&
      candidate.capacity !== "needs login",
  );
  if (available.length) choices = available;
  const alternatives = choices.filter(
    ({ candidate }) => !request.avoid?.includes(candidate.engine),
  );
  if (alternatives.length) choices = alternatives;
  const otherFamilies = choices.filter(
    (choice) => !isAvoidedFamily(request, choice),
  );
  if (otherFamilies.length) choices = otherFamilies;
  if (
    request.task === "architecture" &&
    choices.some((choice) => !choice.architectureFallback)
  )
    choices = choices.filter((choice) => !choice.architectureFallback);
  choices = choices.filter(
    ({ profiledModel }) =>
      !profiledModel ||
      !choices.some(
        ({ profiledModel: other }) =>
          other &&
          modelFamily(other.model.id) === modelFamily(profiledModel.model.id) &&
          compareVersions(
            modelVersion(other.model.id),
            modelVersion(profiledModel.model.id),
          ) > 0,
      ),
  );
  if (maximumTier) {
    const withinTierCap = choices.filter(
      (choice) => choiceTierRank(choice) <= tierRank[maximumTier],
    );
    if (withinTierCap.length) choices = withinTierCap;
  }
  return choices.sort(
    (a, b) =>
      Math.abs(choiceTierRank(a) - tierRank[tier]) -
        Math.abs(choiceTierRank(b) - tierRank[tier]) ||
      choiceTierRank(b) - choiceTierRank(a) ||
      listPrice(a.profiledModel) - listPrice(b.profiledModel) ||
      capacityRank(a.candidate.capacity) - capacityRank(b.candidate.capacity) ||
      Number(!!b.candidate.preferred) - Number(!!a.candidate.preferred),
  );
}

const describeEvidence = ({
  acceptance,
  count,
  costPerAccepted,
}: DeliveryEvidence) =>
  `accepted ${Math.round(100 * acceptance)}% of ${Math.round(count)}${costPerAccepted === undefined ? "" : `, about $${costPerAccepted.toFixed(2)} per accepted delivery`}`;

function describeRoute(
  request: RouteRequest,
  tier: Tier,
  capped: Tier | undefined,
  choice: RankedRouteCandidate,
  evidence?: DeliveryEvidence,
): RouteChoice {
  const { candidate, profiledModel } = choice;
  const profile = profiledModel?.profile;
  const version = profiledModel && modelVersion(profiledModel.model.id);
  const previousVersion =
    version &&
    profile?.checkedVersion &&
    isNumericVersion(version) &&
    isNumericVersion(profile.checkedVersion) &&
    compareVersions(version, profile.checkedVersion) < 0;
  const efforts = profiledModel?.model.efforts ?? [];
  const effort = !profiledModel
    ? request.effort
    : [request.effort, profile && tierEffort[profile.tier]].find(
        (value) => value && efforts.includes(value),
      );
  const description = profile
    ? `${profile.family} (${profile.tier}${profile.tier === tier ? "" : `; closest to ${tier}`})`
    : "engine default model; no verified profile";
  const reason = [`${request.task}: ${description}`];
  if (capped)
    reason.push(`tier ${capped} capped to ${tier} for ${request.task}`);
  if (effort) reason.push(`effort ${effort}`);
  if (profile)
    reason.push(
      `${previousVersion ? "previous version" : "newest version"}${profiledModel?.inherited ? ", inherited profile" : ""}`,
    );
  if (request.task === "image")
    reason.push("engine image generation capability");
  if (choice.architectureFallback)
    reason.push(
      "architecture fallback: strong model with debug, research or review",
    );
  if (evidence) reason.push(describeEvidence(evidence));
  reason.push(`capacity ${candidate.capacity || "unknown"}`);
  if (
    candidate.capacity === "exhausted" ||
    candidate.capacity === "needs login"
  )
    reason.push("no available alternative");
  if (candidate.preferred) reason.push("preferred engine");
  if (request.avoid?.includes(candidate.engine))
    reason.push("no alternative to avoided engine");
  if (isAvoidedFamily(request, choice))
    reason.push("no alternative to avoided model family");
  return {
    engine: candidate.engine,
    model:
      profiledModel?.model.id ??
      candidate.models.find((profiledModel) => profiledModel.model.isDefault)
        ?.model.id,
    effort,
    reason: `${reason.join("; ")}.`,
    ...(profile && { tier: profile.tier }),
    ...(capped && { capped }),
  };
}

function chooseRoute(
  request: RouteRequest,
  choices: RankedRouteCandidate[],
  tier: Tier,
  capped?: Tier,
) {
  const baseline = choices[0];
  if (!baseline) return;
  if (!request.learning || request.learning === "off")
    return describeRoute(request, tier, capped, baseline);

  const { winner, evidence } = bestByEvidence(request, choices, baseline);
  return describeRoute(request, tier, capped, winner, evidence);
}

function bestByEvidence(
  request: RouteRequest,
  choices: RankedRouteCandidate[],
  baseline: RankedRouteCandidate,
): { winner: RankedRouteCandidate; evidence?: DeliveryEvidence } {
  const evidenceFor = ({ candidate, profiledModel }: RankedRouteCandidate) =>
    profiledModel &&
    deliveryEvidence(request.stats, candidate.engine, profiledModel.model.id);
  let winner = baseline;
  const baselineEvidence = evidenceFor(baseline);
  let evidence = baselineEvidence;
  for (const alternative of choices) {
    if (choiceTierRank(alternative) < choiceTierRank(baseline)) continue;
    const alternativeEvidence = evidenceFor(alternative);
    const isSameTier = choiceTierRank(alternative) === choiceTierRank(baseline);
    if (
      !alternativeEvidence ||
      !isBetterDelivery(alternativeEvidence, baselineEvidence, isSameTier) ||
      (winner !== baseline &&
        compareDeliveries(alternativeEvidence, evidence!) >= 0)
    )
      continue;
    winner = alternative;
    evidence = alternativeEvidence;
  }
  return { winner, evidence };
}
