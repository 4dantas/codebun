import { providerEngine, type EngineId } from "../types";
import {
  compareVersions,
  isNumericVersion,
  modelFamily,
  modelVersion,
} from "./family";
import {
  statsKey,
  type EngineCapabilities,
  type OutcomeStats,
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

function learnedOutcome(stats?: OutcomeStats) {
  if (!stats) return;
  const count = stats.success + stats.failure;
  if (count >= 5)
    return { count, successes: stats.success + 1, total: count + 2 };
}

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

function choicesForEngine(
  candidate: RouteCandidate,
  request: RouteRequest,
  tier: Tier,
): RankedRouteCandidate[] {
  if (request.task === "image" && !candidate.capabilities.imageGeneration)
    return [];
  const families = new Map<string, ProfiledModel>();
  for (const profiledModel of candidate.models) {
    if (!canRouteModel(profiledModel, candidate.engine, request.task)) continue;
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

function describeRoute(
  request: RouteRequest,
  tier: Tier,
  capped: Tier | undefined,
  choice: RankedRouteCandidate,
  outcome?: ReturnType<typeof learnedOutcome>,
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
  if (outcome)
    reason.push(
      `learned ${Math.round((100 * outcome.successes) / outcome.total)}% of ${outcome.count}`,
    );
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

  const outcomeFor = ({ candidate, profiledModel }: RankedRouteCandidate) =>
    profiledModel &&
    learnedOutcome(
      request.stats?.[statsKey(candidate.engine, profiledModel.model.id)],
    );
  let winner = baseline;
  let outcome = outcomeFor(winner);
  let hasLearnedEvidence = false;
  for (const alternative of choices.slice(1)) {
    if (!outcome || choiceTierRank(alternative) !== choiceTierRank(baseline))
      break;
    const alternativeOutcome = outcomeFor(alternative);
    if (!alternativeOutcome) continue;
    const delta =
      alternativeOutcome.successes * outcome.total -
      outcome.successes * alternativeOutcome.total;
    if (10 * Math.abs(delta) < alternativeOutcome.total * outcome.total)
      continue;
    hasLearnedEvidence = true;
    if (delta > 0) {
      winner = alternative;
      outcome = alternativeOutcome;
    }
  }
  if (request.learning === "on")
    return describeRoute(
      request,
      tier,
      capped,
      winner,
      hasLearnedEvidence ? outcome : undefined,
    );
  const route = describeRoute(request, tier, capped, baseline);
  if (winner !== baseline) {
    const { engine, model, reason } = describeRoute(
      request,
      tier,
      capped,
      winner,
      outcome,
    );
    route.shadow = { engine, model, reason };
  }
  return route;
}
