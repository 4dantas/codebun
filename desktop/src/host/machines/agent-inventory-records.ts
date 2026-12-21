import type { MachineAgentInventory } from "../../../../src/domain/execution-settings";
import type { MachineAgentsReport } from "../../contracts/machines";

const inventories = new Map<string, MachineAgentInventory>();

export function recordAgentInventory(machineId: string, report: MachineAgentsReport) {
  if (report.status !== "ready" || !report.agents) return;
  const { agents, rtk, readAt = Date.now() } = report;
  const isSuperseded = (inventories.get(machineId)?.checkedAt ?? 0) > readAt;
  if (isSuperseded) return;
  inventories.set(machineId, { agents, ...(rtk ? { rtk } : {}), checkedAt: readAt });
}

export function readAgentInventory(machineId: string) {
  return inventories.get(machineId);
}

export function forgetAgentInventory(machineId: string) {
  inventories.delete(machineId);
}
