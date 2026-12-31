import type { AgentConnections } from "../../../../src/application/agent-connections";
import type { ExecutionSnapshot } from "../../../../src/domain/execution-settings";
import type { DesktopSession } from "../ports/session-port";
import { openIsolatedExecution, type ExecutionHost } from "./isolated-placement";
import type { Dispatcher } from "./isolated-session";
import { hasExecutionSlot, reachableRemotes, selectDelegateTarget } from "./placement";
import { executionPolicy, listMachines } from "./preferences";
import { slotHolders } from "./remote-slots";
import { dispatchRemoteJob } from "./transport";

export { slotHolders } from "./remote-slots";

type MachineInventory = () => ExecutionSnapshot["machines"];

export function attachExecutionPolicy(
  core: DesktopSession,
  plugins: AgentConnections,
  dispatch: Dispatcher = dispatchRemoteJob,
  machines: MachineInventory = listMachines,
) {
  attachPlacementRules(core, machines);
  attachIsolatedExecution({ core, plugins, dispatch, machines });
}

function attachPlacementRules(
  core: DesktopSession,
  machines: MachineInventory,
) {
  attachRemoteSupport(core, machines);
  attachDelegatePlacement(core, machines);
  attachExecutionMode(core);
}

function attachRemoteSupport(core: DesktopSession, machines: MachineInventory) {
  core.supportsRemote = (engine, machineId) => {
    const policy = executionPolicy(core);
    const directed = { engine, requestedMachineId: machineId };
    const reachable = reachableRemotes(directed, policy, machines());
    return machineId ? reachable.includes(machineId) : reachable.length > 0;
  };
  core.canStartTask = (task) => {
    const policy = executionPolicy(core);
    return (
      !policy.remoteTargets.length ||
      hasExecutionSlot(task, policy, machines(), slotHolders(core))
    );
  };
}

function attachDelegatePlacement(
  core: DesktopSession,
  machines: MachineInventory,
) {
  core.delegateTarget = (task) => {
    const policy = executionPolicy(core);
    if (!policy.remoteTargets.length && !task.requirements) return;
    const inventory = machines();
    const target = selectDelegateTarget(
      task,
      policy,
      inventory,
      slotHolders(core),
    );
    task.placementReason = task.isolated
      ? "isolated"
      : task.review
        ? "review"
        : "capacity";
    task.machineName = inventory.find((machine) => machine.id === target)?.name;
    return target;
  };
}

function attachExecutionMode(core: DesktopSession) {
  core.executionMode = (role) => {
    const { mode, isolateDelegates, remoteTargets } = executionPolicy(core);
    if (mode !== "isolated" && !remoteTargets.length && !isolateDelegates)
      return "standard";
    return role === "delegate" && mode === "auto" && isolateDelegates
      ? "isolated"
      : mode;
  };
}

function attachIsolatedExecution(host: ExecutionHost) {
  const { core, plugins } = host;
  plugins.execution = (engine, options) => {
    const policy = executionPolicy(core);
    const task = core.taskList.get(options.actorId);
    const isolated = policy.mode === "isolated" || task?.isolated;
    const key = JSON.stringify([
      core.conversation.workspace.id,
      core.conversation.id,
      policy,
      !!isolated,
    ]);
    if (!isolated) {
      if (options.actorId === core.main.id) core.main.machineName = undefined;
      return { key };
    }
    const request = { engine, options, policy, key, task };
    return {
      key,
      open: (_selected, sink) => openIsolatedExecution(host, request, sink),
    };
  };
}
