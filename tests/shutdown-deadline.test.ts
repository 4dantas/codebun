import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { fakeAdapters, fixture } from "./helpers";
import { Coordinator } from "../src/application/coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";

test("shutdown gives up a session whose close never confirms instead of hanging", async () => {
  const f = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(new Store(join(f.directory, "state/db")), await loadWorkspace(f.repo), adapters);
  const previous = Coordinator.shutdownActorMs;
  Coordinator.shutdownActorMs = 50;
  try {
    await core.send("hello");
    const opened = Object.values(adapters).flatMap((adapter) => adapter.sessions);
    expect(opened.length).toBeGreaterThan(0);
    for (const record of opened) record.session.close = () => new Promise<void>(() => {});
    const done = await Promise.race([core.shutdown().then(() => "closed"), Bun.sleep(2000).then(() => "hung")]);
    expect(done).toBe("closed");
  } finally {
    Coordinator.shutdownActorMs = previous;
    await f.cleanup();
  }
});
