import type { ExecutionSnapshot } from "../../../../src/domain/execution-settings";
import type { Task } from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import { reachableRemotes, freeRemotes, type SlotHolder } from "./placement";

export type Policy = ExecutionSnapshot["effective"];

export const principalTargets = new WeakMap<DesktopSession, string>();

export async function holdPrincipalSlot<Reply>(
  core: DesktopSession,
  target: string,
  dispatchPrincipalJob: () => Promise<Reply>,
) {
  principalTargets.set(core, target);
  try {
    return await dispatchPrincipalJob();
  } finally {
    principalTargets.delete(core);
    void core.startQueuedTasks();
  }
}

export function slotHolders(core: DesktopSession): SlotHolder[] {
  const target = principalTargets.get(core);
  if (!target) return core.tasks;
  return [
    ...core.tasks,
    { id: core.main.id, state: "running", executionTarget: target },
  ];
}

export const FREE_REMOTE_POLL_MS = 250;

export interface RemoteReservation {
  core: DesktopSession;
  task: Task;
  policy: Policy;
  machines: () => ExecutionSnapshot["machines"];
  checkPolicy(): void;
}

export async function reserveFreeRemote(reservation: RemoteReservation) {
  const { core, task, checkPolicy } = reservation;
  const preferred = task.requestedMachineId ?? task.executionTarget;
  const moveReservation = (target?: string) => {
    if (task.executionTarget === target) return;
    task.executionTarget = target;
    if (target && preferred && target !== preferred)
      task.placementReason = "rerouted";
    core.saveTask(task);
  };
  try {
    for (;;) {
      checkPolicy();
      const availability = remoteAvailability(reservation, preferred);
      if (availability.isUnreachable) return;
      if (availability.target) {
        moveReservation(availability.target);
        return availability.target;
      }
      if (core.closing || core.actors.get(task.id)?.state === "cancelling")
        return;
      moveReservation(undefined);
      await Bun.sleep(FREE_REMOTE_POLL_MS);
    }
  } finally {
    task.executionTarget ??= preferred;
  }
}

function remoteAvailability(
  { core, task, policy, machines }: RemoteReservation,
  preferred?: string,
) {
  const required = task.requestedMachineId;
  const inventory = machines();
  const reachable = reachableRemotes(task, policy, inventory, slotHolders(core));
  if (!reachable.length || (required && !reachable.includes(required)))
    return { isUnreachable: true };
  const free = freeRemotes(task, policy, inventory, slotHolders(core));
  const target =
    free.find((candidate) => candidate === preferred) ??
    (required ? undefined : free[0]);
  return { isUnreachable: false, target };
}

export function selectPrincipalRemote(candidates: string[], free: string[]) {
  return (
    free.find((candidate) => candidate === candidates[0]) ??
    free[0] ??
    candidates[0]
  );
}
