import type { Preferences } from "../../../../src/ports/persistence";
import { t } from "../../../../src/i18n/core";
import { killProcessGroup } from "../../../../src/adapters/process/process";
import type { HostContext, Service } from "../api/host";
import type { HostFeature } from "../registry.host";
import { createHostContext } from "./feature-context";
import type { FeatureSlot, ServiceHost } from "./feature-slot";
import { PreferenceWatcher } from "./preference-watcher";

import { runReportingErrors } from "../../host/composition/run-reporting-errors";

export type { ServiceHost } from "./feature-slot";

function isFeatureEnabled(preferences: Preferences, feature: HostFeature) {
  const saved = preferences.preference(`feature:${feature.manifest.id}`);
  return feature.requiresInstallation ? saved === "1" : saved !== "0";
}

export class FeatureServices {
  idleMs = 5 * 60_000;
  private slots = new Map<string, FeatureSlot>();
  private pendingDrops = new Set<Promise<void>>();
  private readonly preferenceWatcher = new PreferenceWatcher(() => this.dropDisabledSlots());

  constructor(
    private registry: HostFeature[],
    private host: ServiceHost,
  ) {}

  map(): Record<string, boolean> {
    return Object.fromEntries(
      this.registry.map((feature) => [
        feature.manifest.id,
        isFeatureEnabled(this.host.preferences(), feature),
      ]),
    );
  }

  listCatalogManifests() {
    return this.registry
      .map(({ manifest }) => manifest)
      .filter((manifest) => !manifest.isHiddenFromCatalog);
  }

  setEnabled(id: string, enabled: boolean) {
    this.requireFeature(id);
    this.host.preferences().setPreference(`feature:${id}`, enabled ? "1" : "0");
    if (!enabled) this.runReported(id, () => this.drop(id));
  }

  async call(id: string, name: string, input: unknown): Promise<unknown> {
    const plugin = this.requireFeature(id);
    if (!this.map()[id])
      throw new Error(
        t("plugins.featureOff", { name: this.displayName(plugin) }),
      );
    if (!plugin.service) throw this.unknownRequestError(id, name);
    const slot = this.slotFor(plugin);
    const service = await (slot.service ??= this.createService(slot)).catch(
      (error) => {
        if (!slot.closed) this.runReported(id, () => this.drop(id));
        throw error;
      },
    );
    this.assertEnabled(slot);
    const handler =
      Object.hasOwn(service.handlers, name) && service.handlers[name];
    if (typeof handler !== "function") throw this.unknownRequestError(id, name);
    this.restartIdleTimer(slot);
    try {
      return await handler(input);
    } finally {
      this.restartIdleTimer(slot);
    }
  }

  async drop(id: string) {
    const slot = this.slots.get(id);
    if (!slot) return;
    slot.closed = true;
    slot.abort.abort();
    this.slots.delete(id);
    if (!this.slots.size) this.preferenceWatcher.close();
    this.releaseResources(slot);
    const closing = this.disposeService(slot);
    this.pendingDrops.add(closing);
    try {
      await closing;
    } finally {
      this.pendingDrops.delete(closing);
    }
  }

  async reset() {
    const settled = await Promise.allSettled([
      ...[...this.slots.keys()].map((id) => this.drop(id)),
      ...this.pendingDrops,
    ]);
    const failure = settled.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private releaseResources(slot: FeatureSlot) {
    const { id } = slot.plugin.manifest;
    clearTimeout(slot.timer);
    for (const dispose of [...slot.disposers]) this.runReported(id, dispose);
    for (const child of slot.children)
      this.runReported(id, () => killProcessGroup(child.pid));
  }

  private async disposeService(slot: FeatureSlot) {
    const service = await slot.service?.catch(() => undefined);
    slot.disposing = true;
    let disposed: void | Promise<void>;
    try {
      disposed = service?.dispose?.();
    } finally {
      slot.disposing = false;
    }
    await disposed;
  }

  private dropDisabledSlots() {
    for (const [id, current] of this.slots)
      this.runReported(id, () => this.isStillEnabled(current));
  }

  private requireFeature(id: string) {
    const plugin = this.registry.find(
      (candidate) => candidate.manifest.id === id,
    );
    if (!plugin) throw this.unknownRequestError(id, "");
    return plugin;
  }

  private displayName = (plugin: HostFeature) =>
    plugin.manifest.name[this.host.locale()] ?? plugin.manifest.name.en;
  private unknownRequestError = (id: string, name: string) =>
    new Error(
      t("plugins.unknownRequest", { request: name ? `${id}.${name}` : id }),
    );

  private runReported(id: string, work: () => unknown) {
    runReportingErrors(work, (error) => this.host.report(`plugin ${id}`, error));
  }

  private slotFor(plugin: HostFeature): FeatureSlot {
    const id = plugin.manifest.id;
    let slot = this.slots.get(id);
    if (!slot) {
      slot = {
        plugin,
        session: this.host.session(),
        preferences: this.host.preferences(),
        closed: false,
        abort: new AbortController(),
        activeLeases: 0,
        disposers: new Set(),
        children: new Set(),
      };
      this.slots.set(id, slot);
      this.preferenceWatcher.watch(slot.preferences.path);
    }
    return slot;
  }

  private isStillEnabled(slot: FeatureSlot) {
    if (slot.closed) return false;
    if (isFeatureEnabled(slot.preferences, slot.plugin)) return true;
    this.runReported(slot.plugin.manifest.id, () =>
      this.drop(slot.plugin.manifest.id),
    );
    return false;
  }

  private assertEnabled(slot: FeatureSlot) {
    if (!this.isStillEnabled(slot))
      throw new Error(
        t("plugins.featureOff", { name: this.displayName(slot.plugin) }),
      );
  }

  private restartIdleTimer(slot: FeatureSlot) {
    clearTimeout(slot.timer);
    if (this.slots.get(slot.plugin.manifest.id) !== slot) return;
    slot.timer = setTimeout(() => {
      if (
        !slot.activeLeases &&
        this.slots.get(slot.plugin.manifest.id) === slot
      )
        this.runReported(slot.plugin.manifest.id, () =>
          this.drop(slot.plugin.manifest.id),
        );
    }, this.idleMs);
  }

  private async createService(slot: FeatureSlot): Promise<Service> {
    const { default: createFeatureService } = await slot.plugin.service!();
    this.assertEnabled(slot);
    return await createFeatureService(this.hostContextFor(slot));
  }

  private hostContextFor(slot: FeatureSlot): HostContext {
    return createHostContext({
      host: this.host,
      slot,
      isStillEnabled: () => this.isStillEnabled(slot),
      assertEnabled: () => this.assertEnabled(slot),
      restartIdleTimer: () => this.restartIdleTimer(slot),
      runReported: (work) => this.runReported(slot.plugin.manifest.id, work),
    });
  }
}
