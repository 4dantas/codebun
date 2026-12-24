import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { modelsKey } from "../src/application/models";
import type { EngineId, Task } from "../src/domain/types";
import type { ModelProfile, Tier } from "../src/domain/models/types";
import {
  approveModelProfile,
  proposeModelProfile,
} from "../src/application/model-profiles";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

const selection = ({ engine, model, routeReason }: Task) => ({
  engine,
  model,
  routeReason,
});

async function setup() {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  for (const adapter of Object.values(adapters)) adapter.hold = true;
  const core = createCoordinator(store, await loadWorkspace(sandbox.repo), adapters);
  function catalog(engine: EngineId, ids: string[]) {
    store.setPreference(
      modelsKey(engine),
      JSON.stringify(ids.map((id) => ({ id, name: id, efforts: [] }))),
    );
  }
  function profile(family: string, tier: Tier, verified = true) {
    const proposedProfile: ModelProfile = {
      family,
      tier,
      goodAt: ["implement", "debug", "quick", "image"],
      facts: {},
      sources: [
        {
          title: "Fixture",
          url: "https://example.com/bench",
          date: "2026-11-12",
        },
      ],
      status: "proposed",
    };
    proposeModelProfile(store, proposedProfile, []);
    if (verified) approveModelProfile(store, family, []);
  }
  return {
    ...sandbox,
    core,
    store,
    adapters,
    catalog,
    profile,
    cleanup: async () => {
      await core.shutdown();
      await sandbox.cleanup();
    },
  };
}

test("task routes across connected engines by tier, newest version and quota, persisting the reason", async () => {
  const harness = await setup();
  try {
    harness.catalog("codex", ["fixture-6-sol"]);
    harness.catalog("cursor", [
      "fixture-4-opus-high",
      "fixture-5-opus-low",
      "fixture-5-opus-high",
    ]);
    harness.profile("fixture-sol", "balanced");
    harness.profile("fixture-opus", "strong");
    const task = await harness.core.spawn(harness.core.main.id, {
      prompt: "Investigate",
      task: "debug",
    });
    expect(task).toMatchObject({
      engine: "cursor",
      model: "fixture-5-opus-high",
      task: "debug",
    });
    expect(task.routeReason).toContain("debug: fixture-opus (strong)");
    expect(
      harness.store.tasks(harness.core.conversation.id).find((item) => item.id === task.id)
        ?.routeReason,
    ).toBe(task.routeReason);
    harness.catalog("claude", ["fixture-6-sol"]);
    harness.core.setDelegation("codex");
    harness.core.usageReports = [
      {
        engine: "codex",
        status: "available",
        checkedAt: "2026-11-12",
        windows: [{ name: "Session", usedPercent: 85 }],
      },
      {
        engine: "claude",
        status: "available",
        checkedAt: "2026-11-12",
        windows: [{ name: "Session", usedPercent: 20 }],
      },
    ];
    expect(
      (
        await harness.core.spawn(harness.core.main.id, {
          prompt: "Implement",
          task: "implement",
        })
      ).engine,
    ).toBe("claude");
  } finally {
    await harness.cleanup();
  }
});

test("explicit engine restricts routing; explicit model and spawns without task preserve defaults", async () => {
  const harness = await setup();
  try {
    harness.catalog("codex", ["fixture-6-sol", "fixture-7-reasoner"]);
    harness.catalog("claude", ["fixture-5-opus"]);
    harness.profile("fixture-sol", "balanced");
    harness.profile("fixture-reasoner", "strong");
    harness.profile("fixture-opus", "strong");
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, {
          prompt: "Debug",
          engine: "codex",
          task: "debug",
        }),
      ),
    ).toMatchObject({ engine: "codex", model: "fixture-7-reasoner" });
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, {
          prompt: "Explicit",
          engine: "codex",
          model: "explicit-model",
          task: "debug",
        }),
      ),
    ).toMatchObject({
      engine: "codex",
      model: "explicit-model",
      routeReason: undefined,
    });
    expect(
      selection(await harness.core.spawn(harness.core.main.id, { prompt: "Default" })),
    ).toMatchObject({
      engine: "codex",
      model: undefined,
      routeReason: undefined,
    });
    harness.core.setDelegation("claude");
    expect(
      selection(await harness.core.spawn(harness.core.main.id, { prompt: "Preferred" })),
    ).toMatchObject({ engine: "claude", model: undefined });
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, {
          prompt: "Named on parent",
          model: "parent-model",
          task: "debug",
        }),
      ),
    ).toMatchObject({ engine: "claude", model: undefined });
  } finally {
    await harness.cleanup();
  }
});

test("a family named as the model means its newest model offered; ids and unknown names stay as given", async () => {
  const harness = await setup();
  try {
    harness.catalog("claude", ["fixture-opus-5", "fixture-opus-5-5", "fixture-haiku-5-5"]);
    const model = async (name: string) =>
      selection(await harness.core.spawn(harness.core.main.id, { prompt: "Named", engine: "claude", model: name, task: "review", tier: "strong", reason: "hard" })).model;
    expect(await model("fixture-opus")).toBe("fixture-opus-5-5");
    expect(await model("fixture-opus-5")).toBe("fixture-opus-5");
    expect(await model("opus")).toBe("opus");
    harness.core.setAvailability("session", { models: { claude: ["fixture-opus-5", "fixture-haiku-5-5"] } });
    expect(await model("fixture-opus")).toBe("fixture-opus-5");
  } finally {
    await harness.cleanup();
  }
});

test("availability, pending proposals and image capabilities constrain routing; no route falls back", async () => {
  const harness = await setup();
  try {
    harness.catalog("codex", ["fixture-6-sol"]);
    harness.catalog("claude", ["fixture-5-opus"]);
    harness.profile("fixture-sol", "balanced", false);
    harness.profile("fixture-opus", "strong");
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, { prompt: "Debug", task: "debug" }),
      ),
    ).toMatchObject({ engine: "claude", model: "fixture-5-opus" });
    harness.core.setAvailability("session", {
      agents: ["codex"],
      models: { codex: ["fixture-6-sol"] },
    });
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, {
          prompt: "Pending",
          task: "implement",
        }),
      ),
    ).toMatchObject({
      engine: "codex",
      model: undefined,
      routeReason: undefined,
    });
    approveModelProfile(harness.store, "fixture-sol", []);
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, {
          prompt: "Approved",
          task: "image",
        }),
      ),
    ).toMatchObject({ engine: "codex", model: "fixture-6-sol" });
    harness.core.setAvailability("session", { agents: ["claude"] });
    expect(
      selection(
        await harness.core.spawn(harness.core.main.id, {
          prompt: "No image tools",
          task: "image",
        }),
      ),
    ).toMatchObject({
      engine: "claude",
      model: undefined,
      routeReason: undefined,
    });
    harness.core.engineEnabled = (engine) => engine === "codex";
    await expect(
      harness.core.spawn(harness.core.main.id, {
        prompt: "Disabled",
        engine: "claude",
        task: "debug",
      }),
    ).rejects.toThrow();
  } finally {
    await harness.cleanup();
  }
});

test("orchestration summarizes available verified families once per engine and explains sourcing", async () => {
  const harness = await setup();
  try {
    harness.catalog("cursor", [
      "fixture-4-opus-high",
      "fixture-5-opus-low",
      "fixture-5-opus-high",
    ]);
    harness.catalog("claude", ["fixture-5-pending"]);
    harness.profile("fixture-opus", "strong");
    harness.profile("fixture-pending", "balanced", false);
    const policy = harness.core.orchestration();
    expect(policy).toContain(
      "cursor: fixture-opus → strong: implement,debug,quick,image.",
    );
    expect(
      policy.split("\n").filter((line) => line.startsWith("cursor:")),
    ).toHaveLength(1);
    expect(policy).not.toContain("fixture-pending →");
    expect(policy).toContain("task (");
    expect(policy).toContain("tier is optional");
    expect(policy).toContain("consulted now");
    expect(policy).toContain("never memory alone");
  } finally {
    await harness.cleanup();
  }
});

test("routing uses the parent's engine to break ties and respects offered model ids", async () => {
  const harness = await setup();
  try {
    harness.catalog("codex", ["fixture-6-sol", "fixture-7-sol"]);
    harness.catalog("cursor", ["fixture-7-sol"]);
    harness.profile("fixture-sol", "balanced");
    const parent = await harness.core.spawn(harness.core.main.id, {
      prompt: "Parent",
      engine: "cursor",
    });
    const child = await harness.core.spawn(parent.id, {
      prompt: "Child",
      task: "implement",
    });
    expect(child.engine).toBe("cursor");
    harness.core.setAvailability("session", {
      agents: ["codex"],
      models: { codex: ["fixture-6-sol"] },
    });
    expect(
      await harness.core.spawn(harness.core.main.id, {
        prompt: "Offered",
        task: "implement",
      }),
    ).toMatchObject({ engine: "codex", model: "fixture-6-sol" });
    harness.core.setAvailability("session", {
      agents: ["codex"],
      models: { codex: ["not-in-catalog"] },
    });
    const unavailable = await harness.core.spawn(harness.core.main.id, {
      prompt: "No models",
      task: "implement",
    });
    expect(unavailable.routeReason).toBeUndefined();
    await expect(
      harness.core.spawn(harness.core.main.id, {
        prompt: "Explicit unavailable",
        model: "fixture-7-sol",
        task: "implement",
      }),
    ).rejects.toThrow();
  } finally {
    await harness.cleanup();
  }
});

test("a routed task carries its model's tier effort or an offered explicit one", async () => {
  const harness = await setup();
  try {
    harness.store.setPreference(
      modelsKey("codex"),
      JSON.stringify([{ id: "fixture-6-sol", name: "Sol", efforts: ["low", "medium", "high", "xhigh"] }]),
    );
    harness.profile("fixture-sol", "balanced");
    const quick = await harness.core.spawn(harness.core.main.id, { prompt: "Find", task: "quick" });
    expect(quick).toMatchObject({ engine: "codex", effort: "medium", routeTier: "balanced" });
    expect(quick.routeReason).toContain("effort medium");
    const pinned = await harness.core.spawn(harness.core.main.id, { prompt: "Fix", task: "implement", effort: "xhigh" });
    expect(pinned.effort).toBe("xhigh");
  } finally {
    await harness.cleanup();
  }
});

test("the principal hears list prices and when to ask for each tier", async () => {
  const harness = await setup();
  try {
    harness.catalog("codex", ["gpt-6.1-sol"]);
    const policy = harness.core.orchestration();
    expect(policy).toContain("gpt-sol → strong $2/$10:");
    expect(policy).toContain("fast for lookups, extraction, renames");
    expect(policy).toContain("needs reason");
  } finally {
    await harness.cleanup();
  }
});

test("tier strong outside its default tasks without a reason falls back to default routing, and retry_of marks the earlier attempt failed", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.hold = false;
    harness.catalog("codex", ["fixture-6-sol", "fixture-6-luna"]);
    harness.profile("fixture-sol", "strong");
    harness.profile("fixture-luna", "balanced");
    const plain = await harness.core.spawn(harness.core.main.id, { prompt: "Fix", task: "implement", tier: "strong" });
    expect(plain).toMatchObject({ routeTier: "balanced", model: "fixture-6-luna" });
    expect(plain.routeReason).toContain("without reason");
    expect(plain.tier).toBeUndefined();
    expect(plain.tierReason).toBeUndefined();
    const pinned = await harness.core.spawn(harness.core.main.id, { prompt: "Fix", task: "implement", tier: "strong", model: "fixture-6-sol" });
    expect(pinned.model).toBe("fixture-6-sol");
    const first = await harness.core.spawn(harness.core.main.id, { prompt: "Fix", task: "implement", tier: "strong", reason: "cross-cutting refactor" });
    expect(first.tierReason).toBe("cross-cutting refactor");
    expect((await harness.core.spawn(harness.core.main.id, { prompt: "Debug", task: "debug", tier: "strong" })).tier).toBe("strong");
    await until(() => harness.core.tasks.find((task) => task.id === first.id)?.state === "completed");
    expect(harness.core.tasks.find((task) => task.id === first.id)?.outcome?.verdict).toBe("unverified");
    await expect(harness.core.spawn(harness.core.main.id, { prompt: "Again", task: "implement", retryOf: "nope" })).rejects.toThrow();
    const retry = await harness.core.spawn(harness.core.main.id, { prompt: "Again", task: "implement", tier: "strong", retryOf: first.id });
    expect(retry.retryOf).toBe(first.id);
    expect(harness.core.tasks.find((task) => task.id === first.id)?.outcome).toMatchObject({
      verdict: "failure",
      reason: "replaced by a retry/escalation",
    });
    expect(harness.store.settledDeliveries().map((task) => task.id)).not.toContain(first.id);
  } finally {
    await harness.cleanup();
  }
});

test("a routed cheap attempt that fails runs once more on the next tier, and wait_agent follows it", async () => {
  const harness = await setup();
  try {
    harness.catalog("codex", ["fixture-6-luna"]);
    harness.catalog("claude", ["fixture-6-sol"]);
    harness.profile("fixture-luna", "fast");
    harness.profile("fixture-sol", "balanced");
    harness.adapters.codex.failOpen = true;
    harness.adapters.claude.failOpen = true;
    const cheap = await harness.core.spawn(harness.core.main.id, { prompt: "Rename x to y", task: "quick" });
    expect(cheap).toMatchObject({ engine: "codex", routeTier: "fast" });
    await until(() => !!harness.core.tasks.find((task) => task.id === cheap.id)?.escalatedTo);
    const failed = harness.core.tasks.find((task) => task.id === cheap.id)!;
    expect(failed.outcome?.verdict).toBe("failure");
    const next = harness.core.tasks.find((task) => task.id === failed.escalatedTo)!;
    expect(next).toMatchObject({ engine: "claude", tier: "balanced", escalatedFrom: cheap.id, task: "quick" });
    expect(next.prompt).toContain("A cheaper attempt");
    const final = await harness.core.waitTask(harness.core.main.id, cheap.id, 3000);
    expect(final).toMatchObject({ id: next.id, state: "failed" });
    expect(final.escalatedTo).toBeUndefined();
    harness.core.setAutoEscalate(false);
    const other = await harness.core.spawn(harness.core.main.id, { prompt: "Rename z", task: "quick" });
    await until(() => harness.core.tasks.find((task) => task.id === other.id)?.state === "failed");
    await Bun.sleep(20);
    expect(harness.core.tasks.find((task) => task.id === other.id)?.escalatedTo).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});

test("a task cancelled in the queue still gets an outcome", async () => {
  const harness = await setup();
  try {
    harness.core.setLimits({ maxActors: 2 });
    const running = await harness.core.spawn(harness.core.main.id, { prompt: "Hold", engine: "codex" });
    const queued = await harness.core.spawn(harness.core.main.id, { prompt: "Later", engine: "codex" });
    expect(harness.core.tasks.find((task) => task.id === queued.id)?.state).toBe("queued");
    await harness.core.interruptTask(queued.id);
    expect(harness.core.tasks.find((task) => task.id === queued.id)?.outcome).toMatchObject({ verdict: "unverified" });
    expect(running.id).not.toBe(queued.id);
  } finally {
    await harness.cleanup();
  }
});
