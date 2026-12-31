import { preparePrivateSshCommand } from "../machines/private-command";
import type { MachineInventory } from "../../../../src/ports/machine-inventory";
import { terminalStates } from "../../../../src/domain/types";
import { capacity } from "../execution/placement";
import { slotHolders } from "../execution/policy";
import { refreshHealth } from "../execution/health";
import { executionPolicy, listMachines } from "../execution/preferences";
import { listAutomaticTargets } from "../../../../src/domain/execution-settings";
import type { DesktopSession } from "../ports/session-port";

export function createMachineInventory(
  core: DesktopSession,
  machines: typeof listMachines = listMachines,
): MachineInventory {
  return {
    preparePrivateCommand: preparePrivateSshCommand,
    list() {
      const policy = executionPolicy(core);
      const active = slotHolders(core).filter(
        (task) =>
          task.state !== "queued" &&
          !task.awaitingAuthentication &&
          !terminalStates.includes(task.state),
      );
      const automatic = listAutomaticTargets(policy);
      return machines().map((machine) => {
        const { id, name, kind, health, runtime, installed } = machine;
        const enabled = kind !== "virtual" && policy.remoteTargets.includes(id);
        const directAllowed =
          kind === "ssh"
            ? enabled && policy.internet && policy.credentials
            : undefined;
        const occupied = active.filter(
          (task) => task.executionTarget === id,
        ).length;
        const freeSlots =
          enabled && health?.status === "online" && directAllowed !== false
            ? Math.max(0, capacity(policy, machine) - occupied)
            : 0;
        return {
          id,
          name,
          kind: kind ?? "tls",
          enabled,
          ...(enabled && {
            assignment: automatic.includes(id) ? ("automatic" as const) : ("on_request" as const),
          }),
          directAllowed,
          freeSlots,
          health,
          runtime,
          installed,
        };
      });
    },
    refresh: async () => {
      await refreshHealth(core);
    },
    limits() {
      const { cpu, memoryMiB, diskGiB, internet, lan } = executionPolicy(core);
      return { cpu, memoryMiB, diskGiB, internet, lan };
    },
  };
}
