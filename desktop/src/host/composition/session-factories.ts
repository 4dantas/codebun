import { nativeAdapters } from "../../../../src/adapters/engines";
import { connectionManifests } from "../../../../src/adapters/engines/manifest";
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
import { createHostManagedTools } from "./managed-tools";

export class SessionFactories {
  readonly managedTools;

  constructor(
    private readonly options: HostOptions,
    currentStore: () => LocalCoordinator["store"],
    private readonly guarded: (operation: string, work: () => unknown) => void,
    onRtkEnabledChange: (enabled: boolean) => void,
  ) {
    this.managedTools = createHostManagedTools(options, currentStore, onRtkEnabledChange);
  }

  openStore() {
    return new Store(this.options.statePath);
  }

  makeAgentConnections(store: LocalCoordinator["store"]) {
    return new AgentConnections(
      store,
      this.options.native ?? nativeAdapters(),
      connectionManifests,
    );
  }

  makeCoordinator: SessionSupervisionContext<LocalCoordinator>["makeCoordinator"] =
    (store, workspace, adapters, conversationId, initial) => {
      const core = createCoordinator(
        store,
        workspace,
        adapters,
        conversationId,
        undefined,
        undefined,
        initial,
        Object.values<ManagedToolEntry>(this.managedTools).map((entry) => entry.getTool(store)),
      );
      core.on("agentFileWrite", (write) =>
        this.guarded("agent file write", () =>
          this.options.emit("agentFileWritten", write),
        ),
      );
      core.on("panelShow", (target) =>
        this.guarded("panel show", () =>
          this.options.emit("panelShow", target),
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
