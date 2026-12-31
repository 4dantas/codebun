import type { DeliveryCost } from "../../domain/insights";
import { acceptedShare } from "../../domain/models/outcomes";
import type { MeasuredDelegate } from "./orchestration";
import type { Task } from "../../domain/types";

const minimumAttempts = 5;

type RoutedTask = Task & {
  task: NonNullable<Task["task"]>;
  model: NonNullable<Task["model"]>;
  routeTier: NonNullable<Task["routeTier"]>;
};

function isRoutedEdit(task: Task): task is RoutedTask {
  if (!task.editing || task.group) return false;
  return !!(task.task && task.model && task.routeTier);
}

function deliveryOutcome(task: RoutedTask) {
  const share = acceptedShare({
    ...task,
    changeStatus: task.changeSet?.status,
  });
  if (share === undefined) return;
  const integrated = task.changeSet?.status === "applied";
  if (!integrated && share && !task.changeSet?.integrationFailures) return;
  return { share, integrated };
}

function routeOf(routes: Map<string, DeliveryCost>, task: RoutedTask) {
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
  routes.set(key, route);
  return route;
}

function observeDelivery(
  routes: Map<string, DeliveryCost>,
  { task, delegate }: MeasuredDelegate,
) {
  if (!isRoutedEdit(task)) return;
  const outcome = deliveryOutcome(task);
  if (!outcome) return;
  const route = routeOf(routes, task);
  route.attempts++;
  if (outcome.integrated) route.accepted += outcome.share;
  if (delegate.costUsd !== undefined && !delegate.costPartial) {
    route.priced++;
    route.costUsd += delegate.costUsd;
  }
}

function priceAcceptedDelivery(route: DeliveryCost) {
  if (route.attempts < minimumAttempts) return;
  if (route.priced !== route.attempts || !route.accepted) return;
  route.costPerAcceptedUsd = route.costUsd / route.accepted;
}

export function deliveryCosts(measured: readonly MeasuredDelegate[]) {
  const routes = new Map<string, DeliveryCost>();
  for (const attempt of measured) observeDelivery(routes, attempt);
  const observations = [...routes.values()];
  observations.forEach(priceAcceptedDelivery);
  return observations;
}

function isCheaperPeer(route: DeliveryCost, other: DeliveryCost) {
  if (other.kind !== route.kind || other.tier !== route.tier) return false;
  if (other.costPerAcceptedUsd === undefined) return false;
  if (other.costPerAcceptedUsd >= route.costPerAcceptedUsd!) return false;
  return other.accepted * route.attempts >= route.accepted * other.attempts;
}

export function compareDeliveryCosts(routes: DeliveryCost[]) {
  for (const route of routes) {
    if (route.costPerAcceptedUsd === undefined) continue;
    const alternative = routes
      .filter((other) => isCheaperPeer(route, other))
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
