import {
  providerEngine,
  terminalStates,
  type EngineId,
  type Task,
} from "../../../../src/domain/types";
import {
  listAutomaticTargets,
  type ExecutionSnapshot,
  type TaskRequirements,
} from "../../../../src/domain/execution-settings";
import { estimateTaskResources } from "./executor-capacity";
import { findChrome } from "../live/chrome-installations";
import { t } from "../../../../src/i18n/core";

type Policy = ExecutionSnapshot["effective"];
type Machine = ExecutionSnapshot["machines"][number];
const maxSlots = 4;
const mibPerGiB = 1024;

export function eligibleRemotes(
  policy: Policy,
  machines: Machine[],
  engine: EngineId,
  requirements?: TaskRequirements,
) {
  return policy.remoteTargets.filter((target) => {
    const machine = machines.find((candidate) => candidate.id === target);
    if (!machine || machine.kind === "virtual") return false;
    const health = machine.health;
    if (health && health.status !== "online") return false;
    if (!offers(health, requirements)) return false;
    if (health?.engines && !health.engines.includes(providerEngine(engine)))
      return false;
    if (machine.kind !== "ssh") return true;
    return (
      policy.internet &&
      policy.credentials &&
      machine.accounts?.includes(providerEngine(engine))
    );
  });
}

function offers(health: Machine["health"], requirements?: TaskRequirements) {
  return (
    !requirements?.mcp &&
    (!requirements?.browser || !!health?.browser) &&
    (requirements?.tools ?? []).every((tool) => health?.tools?.includes(tool))
  );
}

function isOfferedLocally(requirements?: TaskRequirements) {
  return (
    (!requirements?.browser || !!findChrome()) &&
    (requirements?.tools ?? []).every((tool) => !!Bun.which(tool))
  );
}

export function capacity(policy: Policy, machine?: Machine) {
  const health = machine?.health;
  if (!health) return maxSlots;
  const { cpu, memoryMiB, diskGiB } = estimateTaskResources(policy);
  return Math.max(
    1,
    Math.floor(
      Math.min(
        maxSlots,
        (health.cpus ?? Infinity) / cpu,
        (health.freeMiB ?? Infinity) / memoryMiB,
        (health.freeDiskMiB ?? Infinity) / (diskGiB * mibPerGiB),
      ),
    ),
  );
}

type Placed = Pick<
  Task,
  | "id"
  | "engine"
  | "isolated"
  | "executionTarget"
  | "requestedMachineId"
  | "requirements"
  | "review"
>;
export type SlotHolder = Pick<
  Task,
  "id" | "state" | "executionTarget" | "awaitingAuthentication"
>;

export function reachableRemotes(
  task: Pick<Placed, "engine" | "executionTarget" | "requestedMachineId" | "requirements" | "review">,
  policy: Policy,
  machines: Machine[],
  tasks: Pick<SlotHolder, "id" | "executionTarget">[] = [],
) {
  const automatic = listAutomaticTargets(policy);
  const reviewed = tasks.find((candidate) => candidate.id === task.review?.reviewTarget);
  const directed = [task.executionTarget, task.requestedMachineId, reviewed?.executionTarget];
  return eligibleRemotes(policy, machines, task.engine, task.requirements).filter(
    (target) => automatic.includes(target) || directed.includes(target),
  );
}

function placements(
  task: Placed,
  policy: Policy,
  machines: Machine[],
  tasks: SlotHolder[],
) {
  const reachable = reachableRemotes(task, policy, machines, tasks);
  const targets = task.executionTarget
    ? reachable.filter((target) => target === task.executionTarget)
    : reachable;
  const requiresRemote =
    task.isolated || policy.mode === "isolated" || policy.isolateDelegates;
  if (
    !requiresRemote &&
    !task.executionTarget &&
    isOfferedLocally(task.requirements)
  ) {
    if (task.requirements?.tests || task.requirements?.mcp) targets.length = 0;
    targets.push("local");
  }
  return targets
    .map((target) => {
      const machine = machines.find((candidate) => candidate.id === target);
      const previous = tasks.filter(
        (other) =>
          other.id !== task.id &&
          other.state !== "queued" &&
          (other.executionTarget ?? "local") === target,
      );
      const active = previous.filter(
        (other) =>
          !terminalStates.includes(other.state) &&
          !other.awaitingAuthentication,
      ).length;
      const slots = target === "local" ? Infinity : capacity(policy, machine);
      const latencySeconds = (machine?.health?.latencyMs ?? 0) / 1000;
      const pressure =
        target === "local"
          ? 1
          : (machine?.health?.load ?? 0) + latencySeconds + 1 / slots;
      return { target, active, slots, pressure, total: previous.length };
    })
    .sort(
      (left, right) =>
        Number(left.active >= left.slots) -
          Number(right.active >= right.slots) ||
        left.active - right.active ||
        left.total - right.total ||
        left.pressure - right.pressure,
    );
}

export function hasExecutionSlot(
  task: Task,
  policy: Policy,
  machines: Machine[],
  tasks: SlotHolder[],
) {
  const candidates = placements(task, policy, machines, tasks);
  return (
    !candidates.length ||
    candidates.some((candidate) => candidate.active < candidate.slots)
  );
}

export function freeRemotes(
  task: Placed,
  policy: Policy,
  machines: Machine[],
  tasks: SlotHolder[],
) {
  return placements(
    { ...task, executionTarget: undefined },
    policy,
    machines,
    tasks,
  )
    .filter(
      (candidate) =>
        candidate.target !== "local" && candidate.active < candidate.slots,
    )
    .map((candidate) => candidate.target);
}

function isUnpinnedReview(task: Task, policy: Policy) {
  if (!task.review) return false;
  const isPinned = task.requirements || task.executionTarget || task.isolated;
  const isPolicyIsolated = policy.mode === "isolated" || policy.isolateDelegates;
  return !isPinned && !isPolicyIsolated;
}

export function selectDelegateTarget(
  task: Task,
  policy: Policy,
  machines: Machine[],
  tasks: SlotHolder[],
) {
  if (isUnpinnedReview(task, policy)) return;
  const selected = placements(task, policy, machines, tasks)[0]?.target;
  if (
    !selected &&
    task.requirements &&
    placements({ ...task, requirements: undefined }, policy, machines, tasks)
      .length
  ) {
    task.infrastructureFailure = true;
    throw new Error(t("execution.requirementsUnmet"));
  }
  return selected === "local" ? undefined : selected;
}
