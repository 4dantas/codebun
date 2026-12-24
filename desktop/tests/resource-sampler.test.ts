import { expect, test } from "bun:test";
import { join } from "node:path";
import { readMetrics } from "../../src/adapters/metrics";
import { Store } from "../../src/adapters/storage/store";
import { loadWorkspace } from "../../src/adapters/workspace/load";
import { createCoordinator } from "../../src/composition/local-coordinator";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { createResourceSampler } from "../src/host/services/resource-sampler";

test("sampling combines simultaneous agents per project and flushes a partial minute on exit", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const workspace = await loadWorkspace(sandbox.repo);
  const coordinator = createCoordinator(store, workspace, fakeAdapters());
  const sample = createResourceSampler((actorId) => ({
    coordinator,
    actor: actorId === "principal" ? {} : { task: { rootId: actorId } },
  }));
  const principal = { actorId: "principal", memoryBytes: 500, builds: 1, cpuPercent: 20 };
  const delegate = { ...principal, actorId: workspace.activeRootId, memoryBytes: 300, builds: 2, memoryKills: 1 };
  const other = { ...principal, actorId: "other", memoryBytes: 900 };
  const current = () => readMetrics(store.db, { projectId: workspace.activeRootId }).performance;
  try {
    sample([principal, delegate, other], true);
    for (let index = 1; index < 12; index++) sample([principal], false);
    expect(current()).toMatchObject({
      peakBytes: 800, peakBuilds: 3, criticalSamples: 1, resourceSamples: 12, memoryKills: 1,
    });
    const second = readMetrics(store.db, { projectId: "other" }).performance;
    expect(second).toMatchObject({ peakBytes: 900, resourceSamples: 1 });
    expect(second?.memoryKills).toBeUndefined();
    sample([{ ...principal, memoryBytes: 950 }], false);
    sample([], false);
    expect(current()).toMatchObject({ peakBytes: 950, resourceSamples: 13, memoryKills: 1 });
  } finally {
    await coordinator.shutdown();
    await sandbox.cleanup();
  }
});
