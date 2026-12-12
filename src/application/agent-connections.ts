import type { ConnectionManifest, AgentConnectionStatus } from "../domain/agent-connections";
import { t } from "../i18n/core";
import { runAsActor } from "../ports/agent-processes";
import type { Preferences } from "../ports/persistence";
import {
  errorMessage,
  type EngineAdapter,
  type EngineId,
  type Probe,
} from "../domain/types";

export class AgentConnections {
  readonly adapters: Record<EngineId, EngineAdapter>;
  private readonly native: Record<EngineId, EngineAdapter>;
  constructor(
    private preferences: Preferences,
    private builtin: Record<EngineId, EngineAdapter>,
    private manifest: (id: EngineId) => ConnectionManifest,
    private registryAdapters: () => EngineAdapter[] = () => [],
  ) {
    this.native = { ...builtin };
    this.adapters = Object.fromEntries(
      Object.values(builtin).map((adapter) => [adapter.id, this.gate(adapter)]),
    ) as Record<EngineId, EngineAdapter>;
    this.syncRegistryAdapters();
  }
  ids(): EngineId[] {
    return Object.keys(this.adapters) as EngineId[];
  }
  connected = (id: EngineId) => this.preferences.preference(`engine-connected:${id}`) === "1";
  setConnected(id: EngineId, connected: boolean) {
    this.preferences.setPreference(`engine-connected:${id}`, connected ? "1" : "0");
  }
  syncRegistryAdapters() {
    const installed = new Map(this.registryAdapters().map((adapter) => [adapter.id, adapter]));
    for (const id of this.ids())
      if (!Object.hasOwn(this.builtin, id) && !installed.has(id)) {
        delete this.adapters[id];
        delete this.native[id];
      }
    for (const [id, adapter] of installed) {
      this.native[id] = adapter;
      this.adapters[id] = this.gate(adapter);
    }
  }
  probe(id: EngineId): Promise<Probe> {
    const adapter = this.native[id];
    return adapter
      ? adapter.probe()
      : Promise.resolve({ engine: id, available: false, auth: "", error: this.refusal(id).message });
  }
  status(): Promise<AgentConnectionStatus[]> {
    this.syncRegistryAdapters();
    return Promise.all(
      this.ids().map(async (id) => ({
        ...this.manifest(id),
        connected: this.connected(id),
        probe: await this.native[id]!.probe().catch((error): Probe => ({
          engine: id,
          available: false,
          auth: "",
          error: errorMessage(error),
        })),
      })),
    );
  }
  private refusal(id: EngineId) {
    return new Error(t("plugins.notConnected", { name: this.manifest(id).name }));
  }
  private gate(adapter: EngineAdapter): EngineAdapter {
    const id = adapter.id;
    const refusal = () => this.refusal(id);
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
        const session = await runAsActor(options.actorId, () => adapter.open(options, sink));
        if (!this.connected(id)) {
          await session.close().catch(() => {});
          throw refusal();
        }
        const connectedTurn = whenConnected(session.turn.bind(session))!;
        session.turn = (prompt) => runAsActor(options.actorId, () => connectedTurn(prompt));
        const listModels = whenConnected(session.listModels?.bind(session));
        if (listModels) session.listModels = listModels;
        const readUsage = whenConnected(session.readUsage?.bind(session));
        if (readUsage) session.readUsage = readUsage;
        return session;
      },
    };
  }
}
