import { dirname, join } from "node:path";
import { Lightpanda } from "../../../../src/adapters/browser/lightpanda";
import { Codegraph } from "../../../../src/adapters/codegraph";
import { Rtk } from "../../../../src/adapters/rtk";
import type { ManagedTool } from "../../../../src/ports/managed-tool";
import type { Preferences } from "../../../../src/ports/persistence";
import type { HostOptions } from "../ports/host-ports";
import type { ManagedToolEntry } from "../ports/managed-tools";

function createSharedTool<Tool extends ManagedTool & { shutdown(): Promise<void> }>(
  createTool: () => Tool,
) {
  let sharedTool: Tool | undefined;
  return {
    getTool: (_store?: Preferences) => (sharedTool ??= createTool()),
    shutdown: () => sharedTool?.shutdown(),
  };
}

export function createHostManagedTools(
  options: HostOptions,
  currentStore: () => Preferences,
  onRtkEnabledChange: (enabled: boolean) => void,
) {
  const preferences: Pick<Preferences, "preference" | "setPreference"> = {
    preference: (key) => currentStore().preference(key),
    setPreference: (key, preference) => currentStore().setPreference(key, preference),
  };
  const statePath = options.statePath;
  const managedDirectory = (id: string) =>
    statePath ? { dir: join(dirname(statePath), id) } : {};
  const rtkByStore = new WeakMap<Preferences, Rtk>();

  return {
    [Rtk.id]: {
      getTool(store = currentStore()) {
        const existing = rtkByStore.get(store);
        if (existing) return existing;
        const rtk = new Rtk(store, options.rtk, onRtkEnabledChange);
        rtkByStore.set(store, rtk);
        return rtk;
      },
      installHomepage: "https://www.rtk-ai.app/",
    },
    [Lightpanda.id]: createSharedTool(() => new Lightpanda(preferences, {
      ...managedDirectory(Lightpanda.id),
      ...options.browser,
    })),
    [Codegraph.id]: createSharedTool(() => new Codegraph(preferences, {
      ...managedDirectory(Codegraph.id),
      ...options.codegraph,
    })),
  } satisfies Record<string, ManagedToolEntry>;
}

export type HostManagedTools = ReturnType<typeof createHostManagedTools>;
