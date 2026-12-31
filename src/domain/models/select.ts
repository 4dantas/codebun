import {
  compareDeliveries,
  deliveryEvidence,
  isBetterDelivery,
  type DeliveryEvidence,
} from "./evidence";
import { describeRoute } from "./route-description";
import { choicesForEngine, rankCandidates } from "./route-ranking";
import {
  choiceTierRank,
  tierRank,
  type RankedRouteCandidate,
  type RouteCandidate,
} from "./route-candidates";
import type { RouteChoice, RouteRequest, Tier } from "./types";

export { tierRank, type RouteCandidate } from "./route-candidates";

const tierCaps: Partial<Record<RouteRequest["task"], Tier>> = {
  quick: "balanced",
  docs: "balanced",
};
const defaultTier = (task: RouteRequest["task"]): Tier =>
  task === "quick"
    ? "fast"
    : task === "debug" || task === "architecture"
      ? "strong"
      : "balanced";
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

function chooseRoute(
  request: RouteRequest,
  choices: RankedRouteCandidate[],
  tier: Tier,
  capped?: Tier,
) {
  const baseline = choices[0];
  if (!baseline) return;
  if (!request.learning || request.learning === "off")
    return describeRoute(request, { tier, capped, choice: baseline });

  const { winner, evidence } = bestByEvidence(request, choices, baseline);
  return describeRoute(request, { tier, capped, choice: winner, evidence });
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
