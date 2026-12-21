import type { DeliveryCost } from "../../domain/insights";
import type { MeasuredDelegate } from "./orchestration";

const minimumAttempts = 5;

export function deliveryCosts(measured: readonly MeasuredDelegate[]) {
  const routes = new Map<string, DeliveryCost>();
  for (const { task, delegate } of measured) {
    if (
      !task.editing ||
      !task.task ||
      !task.model ||
      !task.routeTier ||
      task.group
    )
      continue;
    if (
      task.outcome?.verdict !== "success" &&
      task.outcome?.verdict !== "failure"
    )
      continue;
    const integrated = task.changeSet?.status === "applied";
    if (
      !integrated &&
      task.outcome.verdict === "success" &&
      !task.changeSet?.integrationFailures
    )
      continue;
    const { engine, model, routeTier: tier, task: kind } = task;
    const key = JSON.stringify([kind, tier, engine, model]);
    const route = routes.get(key) ?? {
      kind,
      tier,
      engine,
      model,
      attempts: 0,
      accepted: 0,
      priced: 0,
      costUsd: 0,
    };
    route.attempts++;
    if (integrated && task.outcome.verdict === "success") route.accepted++;
    if (delegate.costUsd !== undefined && !delegate.costPartial) {
      route.priced++;
      route.costUsd += delegate.costUsd;
    }
    routes.set(key, route);
  }
  const observations = [...routes.values()];
  for (const route of observations) {
    if (
      route.attempts < minimumAttempts ||
      route.priced !== route.attempts ||
      !route.accepted
    )
      continue;
    route.costPerAcceptedUsd = route.costUsd / route.accepted;
  }
  return observations;
}

export function compareDeliveryCosts(routes: DeliveryCost[]) {
  for (const route of routes) {
    if (route.costPerAcceptedUsd === undefined) continue;
    const alternative = routes
      .filter(
        (other) =>
          other.kind === route.kind &&
          other.tier === route.tier &&
          other.costPerAcceptedUsd !== undefined &&
          other.costPerAcceptedUsd < route.costPerAcceptedUsd! &&
          other.accepted * route.attempts >= route.accepted * other.attempts,
      )
      .sort(
        (left, right) => left.costPerAcceptedUsd! - right.costPerAcceptedUsd!,
      )[0];
    if (alternative)
      route.lowerCostPeer = {
        engine: alternative.engine,
        model: alternative.model,
      };
  }
}
