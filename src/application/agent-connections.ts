import type { ConnectionManifest, AgentConnectionStatus } from "../domain/agent-connections";
import { t } from "../i18n/core";
import type { Preferences } from "../ports/persistence";
import {
  engines,
  errorMessage,
  type EngineAdapter,
  type EngineId,
  type Probe,
} from "../domain/types";

export class AgentConnections {
  readonly adapters: Record<EngineId, EngineAdapter>;
  constructor(
    private preferences: Preferences,
    private native: Record<EngineId, EngineAdapter>,
    private manifests: Record<EngineId, ConnectionManifest>,
  ) {
    this.adapters = Object.fromEntries(
      engines.map((id) => [id, this.gate(native[id])]),
    ) as Record<EngineId, EngineAdapter>;
  }
  connected = (id: EngineId) => this.preferences.preference(`engine-connected:${id}`) === "1";
  setConnected(id: EngineId, connected: boolean) {
    this.preferences.setPreference(`engine-connected:${id}`, connected ? "1" : "0");
  }
  probe(id: EngineId): Promise<Probe> {
    return this.native[id].probe();
  }
  status(): Promise<AgentConnectionStatus[]> {
    return Promise.all(
      engines.map(async (id) => ({
        ...this.manifests[id],
        connected: this.connected(id),
        probe: await this.native[id].probe().catch((error): Probe => ({
          engine: id,
          available: false,
          auth: "",
          error: errorMessage(error),
        })),
      })),
    );
  }
  private gate(adapter: EngineAdapter): EngineAdapter {
    const id = adapter.id;
    const refusal = () =>
      new Error(t("plugins.notConnected", { name: this.manifests[id].name }));
    const whenConnected = <Args extends unknown[], Result>(
      call: ((...args: Args) => Promise<Result>) | undefined,
    ) =>
      call &&
      ((...args: Args) =>
        this.connected(id) ? call(...args) : Promise.reject(refusal()));
    return {
      id,
      probe: () =>
        this.connected(id)
          ? adapter.probe()
          : Promise.resolve({
              engine: id,
              available: false,
              auth: "",
              error: refusal().message,
            }),
      readUsage: whenConnected(adapter.readUsage?.bind(adapter)),
      listModels: whenConnected(adapter.listModels?.bind(adapter)),
      seedModels: whenConnected(adapter.seedModels?.bind(adapter)),
      open: async (options, sink) => {
        if (!this.connected(id)) throw refusal();
        const session = await adapter.open(options, sink);
        if (!this.connected(id)) {
          await session.close().catch(() => {});
          throw refusal();
        }
        session.turn = whenConnected(session.turn.bind(session))!;
        const listModels = whenConnected(session.listModels?.bind(session));
        if (listModels) session.listModels = listModels;
        const readUsage = whenConnected(session.readUsage?.bind(session));
        if (readUsage) session.readUsage = readUsage;
        return session;
      },
    };
  }
}
