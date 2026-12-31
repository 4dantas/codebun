import type { ConnectionManifest, AgentConnectionStatus } from "../domain/agent-connections";
import { t } from "../i18n/core";
import { runAsActor } from "../ports/agent-processes";
import type { Preferences } from "../ports/persistence";
import {
  errorMessage,
  type EngineAdapter,
  type EngineId,
  type EventSink,
  type NativeSession,
  type Probe,
  type SessionOptions,
} from "../domain/types";

export class AgentConnections {
  execution?: (engine: EngineId, options: SessionOptions) => {
    key: string;
    open?: EngineAdapter["open"];
  };
  canStart?: (engine: EngineId) => boolean;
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
    for (const fallback of Object.values(this.builtin)) {
      if (installed.has(fallback.id) || this.native[fallback.id] === fallback) continue;
      this.native[fallback.id] = fallback;
      this.adapters[fallback.id] = this.gate(fallback);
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
  private whenConnected<Args extends unknown[], Result>(
    id: EngineId,
    call: ((...args: Args) => Promise<Result>) | undefined,
  ) {
    return call &&
      ((...args: Args) =>
        this.connected(id) ? call(...args) : Promise.reject(this.refusal(id)));
  }
  private ensurePermitted(id: EngineId) {
    if (this.canStart && !this.canStart(id))
      throw new Error(t("core.agentUnavailable", { name: this.manifest(id).name }));
  }
  private gate(adapter: EngineAdapter): EngineAdapter {
    const id = adapter.id;
    return {
      id,
      probe: () =>
        this.connected(id)
          ? adapter.probe()
          : Promise.resolve({
              engine: id,
              available: false,
              auth: "",
              error: this.refusal(id).message,
            }),
      readUsage: this.whenConnected(id, adapter.readUsage?.bind(adapter)),
      listModels: this.whenConnected(id, adapter.listModels?.bind(adapter)),
      seedModels: this.whenConnected(id, adapter.seedModels?.bind(adapter)),
      open: (options, sink) => this.openGatedSession(adapter, options, sink),
    };
  }
  private async openGatedSession(
    adapter: EngineAdapter,
    options: SessionOptions,
    sink: EventSink,
  ): Promise<NativeSession> {
    const id = adapter.id;
    if (!this.connected(id)) throw this.refusal(id);
    this.ensurePermitted(id);
    const selection = this.execution?.(id, options);
    if (options.requireIsolation && !selection?.open) throw new Error(t("core.executionChanged"));
    const open = selection?.open ?? adapter.open.bind(adapter);
    const session = await runAsActor(options.actorId, () => open(options, sink));
    if (selection) session.isExecutionCurrent = () => this.execution?.(id, options).key === selection.key;
    const checkExecution = () => {
      this.ensurePermitted(id);
      if (session.isExecutionCurrent?.() === false) throw new Error(t("core.executionChanged"));
    };
    this.guardSteering(session, checkExecution);
    if (!this.connected(id)) {
      await session.close().catch(() => {});
      throw this.refusal(id);
    }
    this.guardSessionCalls(id, session, { actorId: options.actorId, checkExecution });
    return session;
  }
  private guardSteering(session: NativeSession, checkExecution: () => void) {
    if (!session.steer) return;
    const steer = session.steer.bind(session);
    session.steer = async (text) => {
      checkExecution();
      await steer(text);
    };
  }
  private guardSessionCalls(
    engine: EngineId,
    session: NativeSession,
    guard: { actorId: SessionOptions["actorId"]; checkExecution: () => void },
  ) {
    const connectedTurn = this.whenConnected(engine, session.turn.bind(session))!;
    session.turn = async (prompt) => {
      guard.checkExecution();
      return runAsActor(guard.actorId, () => connectedTurn(prompt));
    };
    const listModels = this.whenConnected(engine, session.listModels?.bind(session));
    if (listModels) session.listModels = listModels;
    const readUsage = this.whenConnected(engine, session.readUsage?.bind(session));
    if (readUsage) session.readUsage = readUsage;
  }
}
