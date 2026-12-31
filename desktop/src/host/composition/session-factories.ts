import { readAgentAccounts } from "../../../../src/application/agent-accounts";
import { isAccountEngine } from "../../../../src/domain/types";
import { accountAdapter, nativeAdapters } from "../../../../src/adapters/engines";
import { connectionManifest } from "../../../../src/adapters/engines/manifest";
import { RegistryAgents } from "../../../../src/adapters/engines/registry/registry-agents";
import { ControlServer } from "../../../../src/adapters/mcp/control";
import { Store } from "../../../../src/adapters/storage/store";
import { AgentConnections } from "../../../../src/application/agent-connections";
import {
  createCoordinator,
  type LocalCoordinator,
} from "../../../../src/composition/local-coordinator";
import type { HostOptions } from "../ports/host-ports";
import type { ManagedToolEntry } from "../ports/managed-tools";
import type { SessionSupervisionContext } from "../sessions/session-supervision";
import { rememberShownResource } from "../sessions/conversation-resources";
import { createHostManagedTools } from "./managed-tools";

export class SessionFactories {
  readonly managedTools;
  readonly registryAgents: RegistryAgents;

  constructor(
    private readonly options: HostOptions,
    currentStore: () => LocalCoordinator["store"],
    private readonly guarded: (operation: string, work: () => unknown) => void,
    onRtkEnabledChange: (enabled: boolean) => void,
  ) {
    this.managedTools = createHostManagedTools(options, currentStore, onRtkEnabledChange);
    this.registryAgents = new RegistryAgents(options.registryAgents);
  }

  openStore() {
    return new Store(this.options.statePath);
  }

  makeAgentConnections(store: LocalCoordinator["store"]) {
    return new AgentConnections(
      store,
      this.options.native ?? nativeAdapters(),
      connectionManifest,
      () => [
        ...this.registryAgents.adapters(),
        ...readAgentAccounts(store).flatMap(({ id }) => {
          if (!isAccountEngine(id)) return [];
          return [accountAdapter(id, this.options.loginCommand?.(id).command)];
        }),
      ],
    );
  }

  makeCoordinator: SessionSupervisionContext<LocalCoordinator>["makeCoordinator"] =
    (store, workspace, adapters, conversationId, initial) => {
      const core = createCoordinator(
        store,
        workspace,
        adapters,
        {
          resumeId: conversationId,
          initialConversation: initial,
          sessionTools: Object.values<ManagedToolEntry>(this.managedTools).map((entry) => entry.getTool(store)),
        },
      );
      core.on("panelShow", (target) =>
        this.guarded("panel show", () => {
          rememberShownResource(store, target);
          this.options.emit("panelShow", target);
        }),
      );
      core.on("whiteboardRequest", (request) =>
        this.guarded("whiteboard request", () =>
          this.options.emit("whiteboardRequest", request),
        ),
      );
      return core;
    };

  makeControl(core: LocalCoordinator) {
    return new ControlServer(core, this.options.invocation);
  }

  shutdownServices() {
    return Promise.allSettled(
      Object.values<ManagedToolEntry>(this.managedTools)
        .filter((entry) => entry.shutdown)
        .map((entry) => entry.shutdown?.()),
    );
  }
}
