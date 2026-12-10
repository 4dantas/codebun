import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { engines } from "../src/domain/types";
import { checkAvailability } from "../src/application/availability";

test("only known agents and non-empty lists are accepted", () => {
  expect(checkAvailability({ agents: ["claude", "claude"] })).toEqual({ agents: ["claude"] });
  expect(checkAvailability({})).toEqual({});
  for (const bad of [
    { agents: [] },
    { agents: ["gpt"] },
    { models: { claude: [] } },
    { models: { gpt: ["x"] } },
    { models: { claude: [""] } },
    "codex",
  ])
    expect(() => checkAvailability(bad)).toThrow();
});

test("a workspace and then a session narrow the agents and models on offer", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const store = new Store(join(sandbox.directory, "state/db"));
  const workspace = await loadWorkspace(sandbox.repo);
  const core = createCoordinator(store, workspace, adapters);
  try {
    core.setAvailability("workspace", {
      agents: ["codex", "claude"],
      models: { claude: ["opus"] },
    });
    const policy = core.orchestration();
    expect(policy).toContain("claude: ");
    expect(policy).toContain("only models: opus");
    expect(policy).not.toContain("antigravity:");
    await expect(
      core.spawn(core.main.id, { engine: "antigravity", prompt: "x" }),
    ).rejects.toThrow(/Antigravity/);
    await expect(
      core.spawn(core.main.id, { engine: "claude", model: "sonnet", prompt: "x" }),
    ).rejects.toThrow(/opus/);
    core.setDelegation("antigravity");
    const pinned = await core.spawn(core.main.id, { prompt: "x" });
    expect(pinned.engine).toBe("codex");
    await core.spawn(core.main.id, { engine: "claude", prompt: "x", effort: "high" });
    await until(() => adapters.claude.sessions.length === 1);
    expect(adapters.claude.sessions[0]!.options.model).toBe("opus");
    expect(adapters.claude.sessions[0]!.options.effort).toBeUndefined();
    await expect(core.switch("antigravity")).rejects.toThrow(/Antigravity/);
    core.setAvailability("workspace", { models: { codex: ["other"] } });
    await expect(core.configure({ model: "fixture" })).rejects.toThrow(/other/);

    core.setAvailability("session", { agents: ["antigravity"] });
    expect(core.availableEngines()).toEqual(["antigravity"]);
    expect(core.allowedModels("codex")).toBeUndefined();
    expect(store.conversation(core.conversation.id)?.availability).toEqual({
      agents: ["antigravity"],
    });
    core.setAvailability("session");
    expect(core.availableEngines()).toEqual([...engines]);
    expect(core.allowedModels("codex")).toEqual(["other"]);
    expect(() => core.setAvailability("session", { agents: [] })).toThrow();
    await until(() => core.tasks.every((t) => ["completed", "cancelled", "failed"].includes(t.state)));
  } finally {
    await core.shutdown();
  }
  const db = join(sandbox.directory, "state/db");
  const next = createCoordinator(new Store(db), workspace, adapters);
  try {
    next.store.setPreference("engine", "codex");
    next.setAvailability("workspace", { agents: ["claude"] });
  } finally {
    await next.shutdown();
  }
  const third = createCoordinator(new Store(db), workspace, adapters);
  try {
    expect(third.conversation.engine).toBe("claude");
  } finally {
    await third.shutdown();
    await sandbox.cleanup();
  }
});

test("an agent left out gets no work, and a required model survives the saved-settings fallback", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  try {
    core.setAvailability("session", { agents: ["claude"] });
    expect(await core.send("hello")).toBe(false);
    expect(core.notice).toContain("Codex");
    expect(adapters.codex.sessions).toHaveLength(0);
    await expect(core.openCall({ engine: "codex" })).rejects.toThrow(/Codex/);
    core.setAvailability("session", { models: { codex: ["only"] } });
    const open = adapters.codex.open.bind(adapters.codex);
    let refused = false;
    adapters.codex.open = async (options, sink) => {
      if (!refused) {
        refused = true;
        throw new Error("unsupported settings");
      }
      return open(options, sink);
    };
    expect(await core.send("hello")).toBe(true);
    expect(refused).toBe(true);
    expect(adapters.codex.sessions[0]!.options.model).toBe("only");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
