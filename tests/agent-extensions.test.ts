import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { Store } from "../src/adapters/storage/store";
import { Rtk } from "../src/adapters/rtk";
import { Lightpanda } from "../src/adapters/browser/lightpanda";
import { Codegraph } from "../src/adapters/codegraph";
import { loadWorkspace } from "../src/adapters/workspace/load";
import type { EngineId, SessionOptions } from "../src/domain/types";

test("the coordinator prepares agent extensions for principals and independent editing worktrees", async () => {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const prepared: { cwd: string; origin?: string; engine: EngineId }[] = [];
  const preparers = core.infrastructure.sessionTools;
  const preparations = preparers.map((tool) =>
    spyOn(tool, "prepare").mockImplementation(
      async (options: SessionOptions, engine: EngineId) => {
        await Promise.resolve();
        if (tool instanceof Rtk || tool instanceof Lightpanda || tool instanceof Codegraph)
          options.instructions += `\n${tool.id}`;
        if (tool instanceof Codegraph)
          prepared.push({ cwd: options.cwd, origin: options.originCwd, engine });
      },
    ),
  );
  const expectedOrder = "\nrtk\nlightpanda\ncodegraph";
  try {
    await core.switch("codex");
    expect(adapters.codex.sessions.at(-1)?.options.instructions).toEndWith(expectedOrder);
    expect(prepared[0]).toEqual({
      cwd: sandbox.repo,
      origin: sandbox.repo,
      engine: "codex",
    });
    const child = await core.spawn(core.main.id, {
      engine: "claude",
      name: "Teste",
      prompt: "Analyze the isolated checkout",
      fresh: true,
      editing: true,
    });
    await until(
      () =>
        core.tasks.find((task) => task.id === child.id)?.state === "completed",
    );
    expect(prepared).toHaveLength(2);
    expect(prepared[1]!.engine).toBe("claude");
    expect(prepared[1]!.origin).toBe(sandbox.repo);
    expect(prepared[1]!.cwd).not.toBe(sandbox.repo);
    const executionRoot = core.tasks.find((task) => task.id === child.id)
      ?.changeSet?.executionRoot;
    expect(executionRoot).toBeDefined();
    expect(prepared[1]!.cwd).toBe(executionRoot!);
    expect(adapters.claude.sessions.at(-1)?.options.instructions).toEndWith(expectedOrder);

    await core.openCall({ engine: "claude" }, true);
    const sideQuestion = adapters.claude.sessions.at(-1)?.options;
    expect(sideQuestion?.readOnly).toBe(true);
    expect(sideQuestion?.instructions).toEndWith("\nrtk");
    expect(prepared).toHaveLength(2);
  } finally {
    for (const preparation of preparations) preparation.mockRestore();
    await core.shutdown();
    await sandbox.cleanup();
  }
});
