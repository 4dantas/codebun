import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { providerEngine } from "../../../../src/domain/types";
import type { MachineAgentsReport } from "../../contracts/machines";
import { dismissFailedInstallation, environmentInstallations } from "../execution/installations";
import { executionPolicy, listMachines, machineDirectory } from "../execution/preferences";
import {
  chooseAgentsToPrepare,
  hostInventoryServices,
  inspectMachineAgents,
  installMachineAgents,
  isAgentCurrent,
  isRtkReady,
  type AgentSelection,
  type InventoryServices,
} from "../machines/agent-inventory";
import { readAgentInventory, recordAgentInventory } from "../machines/agent-inventory-records";
import { prepareSshCommand, REMOTE_PATH_EXPORT } from "../machines/channel";
import { savedSshDestination } from "../machines/profiles";
import { DIRECT_TASK_ENGINES } from "../machines/requests";
import { destinationAddress, type SshDestination } from "../machines/ssh-password";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import { terminalScope } from "../sessions/machine-workspace";
import { installInBackground } from "./host-agent-commands";

type DirectTaskEngine = (typeof DIRECT_TASK_ENGINES)[number];
const INVENTORY_REFRESH_MS = 5 * 60_000;
const refreshingMachines = new Set<string>();
const automaticReadings = new Map<string, number>();
const REMOTE_LOGIN_ARGS: Partial<Record<DirectTaskEngine, string[]>> = {
  codex: ["login", "--device-auth"],
};

function findSshMachine(machineId: string) {
  return listMachines().find((machine) => machine.id === machineId && machine.kind === "ssh");
}

function findSshDestination(machineId: string) {
  return findSshMachine(machineId) && savedSshDestination(machineDirectory(machineId));
}

function isDirectTaskEngine(engine: string): engine is DirectTaskEngine {
  return (DIRECT_TASK_ENGINES as readonly string[]).includes(engine);
}

export function remoteLoginCommand(engine: DirectTaskEngine) {
  const { binary, loginArgs } = agentManifest(engine);
  return REMOTE_PATH_EXPORT + ["exec", binary, ...(REMOTE_LOGIN_ARGS[engine] ?? loginArgs)].join(" ");
}

function bindMachineServices<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  machineId: string,
  address: SshDestination,
): InventoryServices {
  return {
    ...hostInventoryServices,
    isSameMachine: () => {
      const current = findSshDestination(machineId);
      return !!current && destinationAddress(current) === destinationAddress(address);
    },
    readLocalUsage: async () => {
      const rtk = context.managedTools.rtk.getTool();
      return {
        engines: [...new Set(context.connectedEngines().map(providerEngine))],
        usesRtk: rtk.enabled && !!(await rtk.detect()),
      };
    },
  };
}

function showInventory<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  machineId: string,
  report: MachineAgentsReport,
) {
  if (report.status !== "ready" || !findSshMachine(machineId)) return report;
  recordAgentInventory(machineId, report);
  dismissFailedInstallation(machineId, ({ stage, failure }) =>
    stage === "rtk"
      ? isRtkReady(report.rtk)
      : stage === "agent" && isAgentCurrent(report, failure?.failedEngine),
  );
  if (!context.core.closing) context.core.notify();
  return report;
}

async function inspectAndShow<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  machineId: string,
): Promise<MachineAgentsReport> {
  const address = findSshDestination(machineId);
  if (!address) return { status: "invalid" };
  const report = await inspectMachineAgents(address, bindMachineServices(context, machineId, address));
  return showInventory(context, machineId, report);
}

async function installAndShow<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  machineId: string,
  selection: AgentSelection,
): Promise<MachineAgentsReport> {
  const address = findSshDestination(machineId);
  if (!address) return { status: "invalid" };
  const services = bindMachineServices(context, machineId, address);
  const report = await installInBackground(context, machineId, {
    engines: selection.engines,
    first: selection.engines[0] ? { stage: "agent", engine: selection.engines[0] } : { stage: "rtk" },
    install: (reportStage) => installMachineAgents(address, selection, reportStage, services),
    isComplete: ({ status }) => status === "ready",
  });
  if (report.status !== "ready")
    context.guarded("inspect machine agents", () => inspectAndShow(context, machineId));
  return showInventory(context, machineId, report);
}

function isInstalling(machineId: string) {
  return environmentInstallations().some(
    (installation) => installation.target === machineId && !installation.failure,
  );
}

export async function prepareMachineAgents<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  machineId: string,
): Promise<MachineAgentsReport> {
  const report = await inspectAndShow(context, machineId);
  if (report.status !== "ready") return report;
  const selection = chooseAgentsToPrepare(report);
  const hasNothingToInstall = !selection.engines.length && !selection.installsRtk;
  if (hasNothingToInstall || isInstalling(machineId)) return report;
  return installAndShow(context, machineId, selection);
}

function isInventoryDue(machineId: string) {
  const checkedAt = readAgentInventory(machineId)?.checkedAt ?? 0;
  const lastReading = Math.max(checkedAt, automaticReadings.get(machineId) ?? 0);
  return Date.now() - lastReading > INVENTORY_REFRESH_MS;
}

export function refreshAgentInventories<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  checkedMachineId?: string,
) {
  const policy = executionPolicy(context.core);
  const isPermitted = policy.internet && policy.credentials;
  const isScheduled = (machineId: string) =>
    isPermitted && policy.remoteTargets.includes(machineId) && isInventoryDue(machineId);
  const due = listMachines().filter(
    (machine) =>
      machine.kind === "ssh" &&
      !refreshingMachines.has(machine.id) &&
      (machine.id === checkedMachineId || isScheduled(machine.id)),
  );
  for (const { id } of due) {
    refreshingMachines.add(id);
    automaticReadings.set(id, Date.now());
    context.guarded("inspect machine agents", () =>
      inspectAndShow(context, id).finally(() => refreshingMachines.delete(id)),
    );
  }
}

async function signInOnMachine<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  machineId: string,
  engine: DirectTaskEngine,
): Promise<MachineAgentsReport> {
  const machine = findSshMachine(machineId);
  const address = findSshDestination(machineId);
  if (!machine || !address) return { status: "invalid" };
  const { parameters, askpass } = await prepareSshCommand(address, remoteLoginCommand(engine));
  try {
    const { exited } = context.terminals.open({
      command: ["ssh", ...parameters],
      ...(askpass && { environment: { ...process.env, ...askpass.environment } }),
      cwd: machineDirectory(machineId),
      kind: "login",
      title: `${agentManifest(engine).name} · ${machine.name}`,
      workspaceId: terminalScope(context.core.conversation.workspace),
    });
    await exited;
  } finally {
    askpass?.close();
  }
  const report = await inspectAndShow(context, machineId);
  const agent = report.agents?.find((candidate) => candidate.engine === engine);
  const isSignedOut = !!agent && (!agent.installed || agent.isSignedIn === false);
  return isSignedOut ? { ...report, status: "loginFailed", failedEngine: engine } : report;
}

export function machineAgentCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    inspectMachineAgents: ({ id }) => inspectAndShow(context, id),
    installMachineAgents: ({ id, engines, installsRtk }) =>
      installAndShow(context, id, { engines, installsRtk }),
    prepareMachineAgents: ({ id }) => prepareMachineAgents(context, id),
    loginMachineAgent: ({ id, engine }) =>
      isDirectTaskEngine(engine)
        ? signInOnMachine(context, id, engine)
        : { status: "invalid" as const },
  } satisfies Partial<Handlers>;
}
