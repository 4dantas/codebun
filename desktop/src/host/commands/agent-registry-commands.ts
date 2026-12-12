import { t } from "../../../../src/i18n/core";
import { isRegistryEngine, registryEngineId } from "../../../../src/domain/types";
import type { RegistryAgentListing } from "../../../../src/domain/agent-registry";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";
import type { HostCommandsContext } from "../ports/host-command-context";

function requireRegistryAgentId(registryAgentId: unknown): string {
  if (typeof registryAgentId !== "string" || !isRegistryEngine(registryEngineId(registryAgentId)))
    throw new Error(t("acp.registryUnknownAgent", { id: String(registryAgentId) }));
  return registryAgentId;
}

export function agentRegistryCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const refreshConnections = () =>
    context.guarded("refresh plugins", () => context.refreshAgentConnections());
  return {
    agentRegistryList: (input) => context.registryAgents.list(input?.query ?? ""),
    agentRegistryInstall: async ({ id }) => {
      const registryAgentId = requireRegistryAgentId(id);
      const installed = await context.registryAgents.install(registryAgentId);
      context.plugins.syncRegistryAdapters();
      context.handlers.pluginConnect({ id: installed.engine });
      context.toast("info", t("acp.registryInstalled", { name: installed.name, version: installed.version }));
      const listing = (await context.registryAgents.list()).agents.find(
        (agent): agent is RegistryAgentListing => agent.id === registryAgentId,
      );
      return listing!;
    },
    agentRegistryCancel: ({ id }) => context.registryAgents.cancel(requireRegistryAgentId(id)),
    agentRegistryRemove: async ({ id }) => {
      const registryAgentId = requireRegistryAgentId(id);
      const engine = registryEngineId(registryAgentId);
      const installed = context.registryAgents.installed().find((agent) => agent.id === registryAgentId);
      if (context.plugins.ids().includes(engine)) context.handlers.pluginDisconnect({ id: engine });
      await context.registryAgents.remove(registryAgentId);
      context.plugins.syncRegistryAdapters();
      context.core.notify();
      refreshConnections();
      if (installed) context.toast("info", t("acp.registryRemoved", { name: installed.name }));
    },
  } satisfies Partial<Handlers>;
}
