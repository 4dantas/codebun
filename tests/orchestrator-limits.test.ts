import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { t } from "../src/i18n/core";

test("delegates receive their own effort and a timeout cancels a stuck task with a clear reason", async () => {
  const f = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(f.directory, "state/db")),
    await loadWorkspace(f.repo),
    adapters,
  );
  try {
    adapters.claude.hold = true;
    const task = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Slow analysis",
      effort: "high",
      timeoutMs: 1000,
    });
    await until(() => !!adapters.claude.sessions[0]?.wait);
    expect(adapters.claude.sessions[0]!.options.effort).toBe("high");
    expect(adapters.claude.sessions[0]!.prompts[0]).toContain(
      "Time limit: 1 s",
    );
    await until(
      () => core.tasks.find((t) => t.id === task.id)?.state === "cancelled",
      5000,
    );
    const done = core.tasks.find((t) => t.id === task.id)!;
    expect(done.error).toContain("Tempo limite");
    expect(core.main.inbox.join("\n")).toContain(`[${task.name} · high] (id=${task.id}; engine=claude)\n"${t("state.cancelled")}`);
    core.setDelegation("antigravity");
    const other = await core.spawn(core.main.id, {
      prompt: "Quick",
      effort: "high",
    });
    expect(other.engine).toBe("antigravity");
    expect(other.effort).toBeUndefined();
    await expect(
      core.spawn(core.main.id, { prompt: "x", timeoutMs: 10 }),
    ).rejects.toThrow(/timeout_ms/);
    await until(() =>
      core.tasks.every((t) => ["completed", "cancelled"].includes(t.state)),
    );
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});
