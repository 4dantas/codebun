import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { t } from "../src/i18n/core";
import { fakeAdapters, fixture, until } from "./helpers";

async function setup(mode: "auto" | "plan") {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  adapters.claude.hold = adapters.codex.hold = true;
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
    undefined,
    undefined,
    undefined,
    { engine: "claude", mode },
  );
  const finish = async () => {
    for (const adapter of Object.values(adapters))
      for (const session of adapter.sessions)
        session.wait?.resolve({ text: "", status: "cancelled" });
    await core.shutdown();
    await sandbox.cleanup();
  };
  return { core, adapters, finish };
}

const messageOf = (work: () => Promise<unknown>) =>
  work().then(
    () => undefined,
    (error: Error) => error.message,
  );

test("a principal in Plan mode cannot create an editing delegate but can create an analysis one", async () => {
  const { core, finish } = await setup("plan");
  try {
    expect(
      await messageOf(() => core.spawn(core.main.id, { prompt: "edit", editing: true })),
    ).toBe(t("core.planAnalysisOnly"));
    const task = await core.spawn(core.main.id, { prompt: "read", editing: false });
    expect(task.editing).toBe(false);
  } finally {
    await finish();
  }
});

test("a delegate opens in code mode only when editing and its children never exceed it", async () => {
  const { core, adapters, finish } = await setup("auto");
  try {
    const editing = await core.spawn(core.main.id, { prompt: "edit", editing: true, engine: "claude" });
    const reading = await core.spawn(core.main.id, { prompt: "read", editing: false, engine: "codex" });
    await until(() => adapters.claude.sessions.length > 0 && adapters.codex.sessions.length > 0);
    expect(adapters.claude.sessions[0]!.options.mode).toBe("code");
    expect(adapters.codex.sessions[0]!.options.mode).toBe("plan");
    expect(
      await messageOf(() => core.spawn(reading.id, { prompt: "edit", editing: true })),
    ).toBe(t("core.planAnalysisOnly"));
    const child = await core.spawn(editing.id, { prompt: "edit more", editing: true });
    expect(child.editing).toBe(true);
    const readingChild = await core.spawn(editing.id, { prompt: "read", editing: false });
    expect(readingChild.editing).toBe(false);
  } finally {
    await finish();
  }
});

test("switching the conversation to Plan stops editing delegates from creating editing children", async () => {
  const { core, finish } = await setup("auto");
  try {
    const editing = await core.spawn(core.main.id, { prompt: "edit", editing: true });
    await core.configure({ mode: "plan" });
    expect(
      await messageOf(() => core.spawn(editing.id, { prompt: "edit more", editing: true })),
    ).toBe(t("core.planAnalysisOnly"));
  } finally {
    await finish();
  }
});
