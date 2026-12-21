import { z } from "zod";
import type { Coordinator } from "../../application/coordinator";
import { agentName } from "../../domain/agent-identity";
import { canRecoverTask, type Task } from "../../domain/types";
import { t } from "../../i18n/core";
import type { MachineRecord } from "../../ports/machine-inventory";
import type { RegisterTool } from "./bridge-tools";

const machineOperations = [
  "list_machines",
  "get_machine_status",
  "get_machine_capabilities",
  "get_machine_tasks",
  "get_remote_task_result",
] as const;
type MachineOperation = (typeof machineOperations)[number];

const machineIdShape = { machine_id: z.string().min(1) };
const maxResultLength = 8000;

export function registerMachineTools(tool: RegisterTool) {
  tool(
    "list_machines",
    "List the machines CodeBun knows, with their machine_id, whether remote tasks may run on them (enabled), how work reaches them (assignment) and their last reported status. assignment automatic means CodeBun may place delegates there on its own; on_request means the machine takes work only when the user mentions it or asks for work on it, so pass its machine_id only then. On an SSH machine, status, engines and freeSlots describe isolated agents only: setup means that optional isolation is not configured. directAllowed true means spawn_agent can work directly in a folder there with machine_id and directory; when it is false, the person turns on Receives tasks on the machine card and allows Internet and Credentials. Read-only; work reaches a machine only through spawn_agent.",
    {},
  );
  tool(
    "get_machine_status",
    "Current health of one machine: status, load, free memory and disk, and how many of your tasks are active there. On an SSH machine, sshAccess and directAllowed tell whether a direct task (spawn_agent with machine_id and directory) can run; status describes isolated agents only.",
    machineIdShape,
  );
  tool(
    "get_machine_capabilities",
    "What one machine offers: CPUs, architecture, host tools, browser, agent engines and the container limits that apply to tasks. A null CPU, memory or disk limit means CodeBun sets no ceiling for that resource. Use it before choosing machine_id or requires for spawn_agent.",
    machineIdShape,
  );
  tool(
    "get_machine_tasks",
    "Tasks of this conversation that you manage and that are placed on one machine.",
    machineIdShape,
  );
  tool(
    "get_remote_task_result",
    "Read, without waiting, the state, result, error and checks of a task placed on a remote machine. Use review_changes for its diff.",
    { task_id: z.string().min(1) },
  );
}

export function isMachineOperation(method: string): method is MachineOperation {
  return (machineOperations as readonly string[]).includes(method);
}

function statusOf(machine: MachineRecord) {
  return machine.health?.status ?? "unknown";
}

function summarizeMachine(machine: MachineRecord) {
  return {
    machine_id: machine.id,
    name: machine.name,
    kind: machine.kind,
    enabled: machine.enabled,
    assignment: machine.assignment,
    status: statusOf(machine),
    freeSlots: machine.freeSlots,
    directAllowed: machine.directAllowed,
    sshAccess:
      machine.kind === "ssh"
        ? !machine.health
          ? "unknown"
          : machine.health.status === "offline"
            ? "offline"
            : "connected"
        : undefined,
  };
}

function visibleTasks(core: Coordinator, actorId: string) {
  return core.actor(actorId) === core.main
    ? core.tasks
    : core.tasks.filter((task) => core.manages(actorId, task.id));
}

function tasksOn(core: Coordinator, actorId: string, machineId: string) {
  return visibleTasks(core, actorId).filter(
    (task) => task.executionTarget === machineId,
  );
}

function summarizeTask(task: Task) {
  return {
    task_id: task.id,
    name: agentName(task),
    state: task.state,
    engine: task.engine,
    placement: task.placementReason,
    requires: task.requirements,
  };
}

async function readRemoteTaskResult(
  core: Coordinator,
  actorId: string,
  taskId: string,
) {
  const task = await core.waitTask(actorId, taskId, 0);
  if (!task.executionTarget || task.executionTarget === "local")
    throw new Error(t("execution.notRemoteTask"));
  return {
    ...summarizeTask(task),
    machine_id: task.executionTarget,
    result: task.result?.slice(0, maxResultLength),
    error: task.error,
    recoverable: canRecoverTask(task),
    checks: (task.outcome?.checks ?? task.remoteChecks)?.map(
      ({ command, passed }) => ({ command, passed }),
    ),
    filesChanged: task.changeSet?.filesChanged,
  };
}

export async function runMachineOperation(
  core: Coordinator,
  actorId: string,
  method: MachineOperation,
  params: { machine_id?: string; task_id?: string },
) {
  if (method === "get_remote_task_result")
    return readRemoteTaskResult(core, actorId, params.task_id!);
  const inventory = core.machines;
  if (!inventory) throw new Error(t("execution.machinesUnavailable"));
  if (
    method === "list_machines" ||
    method === "get_machine_status" ||
    method === "get_machine_capabilities"
  )
    await inventory.refresh();
  const machines = inventory.list();
  if (method === "list_machines")
    return { machines: machines.map(summarizeMachine) };
  const machine = machines.find(
    (candidate) => candidate.id === params.machine_id,
  );
  if (!machine) throw new Error(t("execution.unknownMachine"));
  if (method === "get_machine_tasks")
    return {
      machine_id: machine.id,
      tasks: tasksOn(core, actorId, machine.id).map(summarizeTask),
    };
  const health = machine.health;
  if (method === "get_machine_status")
    return {
      ...summarizeMachine(machine),
      checkedAt: health?.checkedAt,
      latencyMs: health?.latencyMs,
      load: health?.load,
      freeMiB: health?.freeMiB,
      freeDiskMiB: health?.freeDiskMiB,
      activeTasks: tasksOn(core, actorId, machine.id).filter(
        (task) => core.actors.get(task.id)?.busy,
      ).length,
    };
  return {
    ...summarizeMachine(machine),
    cpus: health?.cpus,
    architecture: health?.architecture,
    tools: health?.tools,
    browser: health?.browser,
    engines: health?.engines ?? machine.installed,
    runtime: machine.runtime,
    limits: inventory.limits(),
  };
}
