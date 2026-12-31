import { recordManualCheck, setExecutionPanelOpen, refreshHealth } from "../execution/health";
import { isRemoteDirectory } from "../../../../src/domain/execution-settings";
import { t } from "../../../../src/i18n/core";
import { executionPolicy, listMachines } from "../execution/preferences";
import type { MachineReport } from "../../contracts/machines";
import type { DesktopSession } from "../ports/session-port";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";

import { sshAliases } from "../machines/address";
import { addMachine, archiveMachine, checkMachine } from "../machines/registry";
import { forgetAgentInventory } from "../machines/agent-inventory-records";
import { prepareMachineAgents, refreshAgentInventories } from "./machine-agent-commands";

function refreshed<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  report: MachineReport,
) {
  context.core.notify();
  return report;
}

export function machineCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    ...machineConnectionCommands(context),
    executionPanelVisibility: async ({ open }) => {
      setExecutionPanelOpen(context.options, open);
      const core=context.core;
      if (open) refreshAgentInventories(context);
      if(open && await refreshHealth(core) && !core.closing) core.notify();
    },
    runSshTask: (input) => runSshTask(context, input),
    checkMachine: async ({ id, prepareRuntime }) => {
      const machine = listMachines().find((machine) => machine.id === id);
      const report = await checkMachine(id, undefined, prepareRuntime);
      if (machine?.kind === "ssh") recordManualCheck(machine, report);
      if (machine?.kind === "ssh" && report.status === "connected") refreshAgentInventories(context, id);
      return refreshed(context, report);
    },
    archiveMachine: async ({ id }) => {
      const report = await archiveMachine(id, () => isMachineSelected(context.core.store, id));
      if (report.status === "archived") forgetAgentInventory(id);
      return refreshed(context, report);
    },
  } satisfies Partial<Handlers>;
}

function machineConnectionCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    machineOptions: async () => {
      context.core.notify();
      return { aliases: await sshAliases() };
    },
    connectMachine: (connection) => connectMachine(context, connection),
    importMachine: async ({ name }) => {
      const client = await context.options.pickFolder();
      return client
        ? refreshed(context, await addMachine({ client, name }))
        : { status: "cancelled" as const };
    },
  } satisfies Partial<Handlers>;
}

async function connectMachine<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  connection: Parameters<Handlers["connectMachine"]>[0],
) {
  if ("kind" in connection)
    return refreshed(
      context,
      await addMachine({ kind: connection.kind, name: connection.name }),
    );
  const { address, name, user, port, password, prepareRuntime } = connection;
  const report = await addMachine({ address, name, user, port, password, prepareRuntime });
  const { id } = report;
  if (report.status === "connected" && id && prepareRuntime === true)
    context.guarded("prepare machine agents", () => prepareMachineAgents(context, id));
  return refreshed(context, report);
}

function canRunOn(core: DesktopSession, target: string) {
  const policy = executionPolicy(core);
  if (!policy.remoteTargets.includes(target) || !policy.internet || !policy.credentials)
    return false;
  return listMachines().some((machine) => machine.id === target && machine.kind === "ssh");
}

async function runSshTask<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  { projectId, conversationId, target, directory, prompt }: Parameters<Handlers["runSshTask"]>[0],
) {
  const { core } = context;
  if (core.conversation.id !== conversationId || core.conversation.workspace.id !== projectId)
    throw new Error(t("execution.targetChanged"));
  if (!isRemoteDirectory(directory)) throw new Error(t("execution.sshDirectory"));
  if (!canRunOn(core, target)) throw new Error(t("execution.remoteRequired"));
  await core.spawn(core.main.id, {
    engine: core.main.engine, prompt, isolated: true, fresh: true,
    editing: core.conversation.mode !== "plan",
  }, { executionTarget: target, sshDirectory: directory });
}

function isMachineSelected(store: DesktopSession["store"], id: string) {
  return store.preferenceKeys("execution-settings:").some((key) => {
    const settings = store.preference(key);
    if (!settings) return false;
    const policy = JSON.parse(settings);
    return (policy.browserTarget ?? policy.target) === id || policy.remoteTargets?.includes(id);
  });
}
