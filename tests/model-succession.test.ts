import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  automaticModel,
  succeedingModel,
  withKnownModels,
  withSucceedingModels,
} from "../src/application/model-succession";
import { modelsKey } from "../src/application/models";
import { publicFactsPreference } from "../src/application/public-model-facts";
import { publicFactsKey } from "../src/domain/models/public-facts";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import type { ModelOption } from "../src/domain/types";
import { fakeAdapters, fixture } from "./helpers";

const catalogue = (...ids: string[]): ModelOption[] =>
  ids.map((id) => ({ id, name: id, efforts: ["low", "high"] }));

function savePrices(
  store: Pick<Store, "setPreference">,
  prices: Record<string, number>,
) {
  const models = Object.fromEntries(
    Object.entries(prices).map(([id, input]) => [
      publicFactsKey(id),
      { price: { input, output: input * 5 } },
    ]),
  );
  store.setPreference(
    publicFactsPreference,
    JSON.stringify({ fetchedAt: Date.now(), models }),
  );
}

async function setup() {
  const sandbox = await fixture();
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  store.setPreference("engine", "claude");
  let offered: ModelOption[] = [];
  const withdrawnModels = new Set<string>();
  const openSession = adapters.claude.open.bind(adapters.claude);
  adapters.claude.open = async (options, sink) => {
    if (withdrawnModels.has(options.model ?? "")) throw new Error("No access");
    const session = await openSession(options, sink);
    session.capabilities.modelOptions = offered;
    session.capabilities.models = offered.map(({ id }) => id);
    return session;
  };
  const core = createCoordinator(
    store,
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const offer = (...ids: string[]) => {
    offered = catalogue(...ids);
    store.setPreference(modelsKey("claude"), JSON.stringify(offered));
  };
  const openedModels = () =>
    adapters.claude.sessions.map(({ options }) => options.model);
  const notes = () =>
    store.messages(core.conversation.id)
      .filter(({ role }) => role === "system")
      .map(({ text }) => text);
  return {
    store,
    core,
    adapters,
    offer,
    withdrawnModels,
    openedModels,
    notes,
    cleanup: async () => {
      await core.shutdown();
      await sandbox.cleanup();
    },
  };
}

test("a live conversation moves to the new version once, and the chat says so", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5");
    await harness.core.configure({ model: "claude-opus-5-5" });
    await harness.core.send("First");
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    await harness.core.send("Second");
    await harness.core.send("Third");
    expect(harness.openedModels()).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-6",
    ]);
    expect(harness.core.conversation.model).toBe("claude-opus-5-6");
    expect(
      harness.notes().filter((text) => text.includes("claude-opus-5-6")),
    ).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("a new version the account cannot open leaves the conversation on the current one", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5");
    await harness.core.configure({ model: "claude-opus-5-5" });
    await harness.core.send("First");
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    harness.withdrawnModels.add("claude-opus-5-6");
    await harness.core.send("Second");
    await harness.core.send("Third");
    expect(harness.openedModels()).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-5",
    ]);
    expect(harness.core.conversation.model).toBe("claude-opus-5-5");
  } finally {
    await harness.cleanup();
  }
});

test("an older version chosen while the new one is offered stays", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    await harness.core.configure({ model: "claude-opus-5-5" });
    await harness.core.send("First");
    expect(harness.openedModels()).toEqual(["claude-opus-5-5"]);
    expect(harness.core.requestedModel()).toBe("claude-opus-5-5");
  } finally {
    await harness.cleanup();
  }
});

test("a dearer new version does not replace the chosen one", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5");
    await harness.core.configure({ model: "claude-opus-5-5" });
    harness.offer("claude-opus-5-5", "claude-opus-6");
    savePrices(harness.store, { "claude-opus-5-5": 4, "claude-opus-6": 9 });
    expect(harness.core.requestedModel()).toBe("claude-opus-5-5");
    savePrices(harness.store, { "claude-opus-5-5": 4, "claude-opus-6": 4 });
    expect(harness.core.requestedModel()).toBe("claude-opus-6");
    const models = catalogue("claude-opus-5-5", "claude-opus-5-6", "claude-opus-6");
    models[0]!.isDefault = true;
    savePrices(harness.store, { "claude-opus-5-5": 4, "claude-opus-6": 9 });
    expect(automaticModel(harness.store, models)).toBe("claude-opus-5-6");
  } finally {
    await harness.cleanup();
  }
});

test("an allowed list follows new versions but not versions left out on purpose", () => {
  const store = { preference: () => undefined };
  const before = () => catalogue("claude-opus-5-5", "claude-sonnet-5-5");
  const after = () =>
    catalogue("claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-6");
  const allowed = { models: { claude: ["claude-opus-5-5"] } };
  const savedBefore = withKnownModels(allowed, before);
  expect(withSucceedingModels(store, savedBefore, after).models?.claude).toEqual(
    ["claude-opus-5-5", "claude-opus-5-6"],
  );
  const respelled = () => catalogue("claude-opus-5-5", "claude-opus-5.6");
  expect(
    withSucceedingModels(store, withKnownModels(allowed, after), respelled).models?.claude,
  ).toEqual(["claude-opus-5-5"]);
  const savedAfter = withKnownModels(allowed, after);
  expect(withSucceedingModels(store, savedAfter, after).models?.claude).toEqual([
    "claude-opus-5-5",
  ]);
  expect(withSucceedingModels(store, allowed, after).models?.claude).toEqual([
    "claude-opus-5-5",
    "claude-opus-5-6",
  ]);
});

test("the built-in price blocks a dearer version when public data lacks it", () => {
  const saved = new Map<string, string>();
  const store = { preference: (key: string) => saved.get(key) };
  savePrices(
    { setPreference: (key, value) => void saved.set(key, value) },
    { "claude-opus-5-5": 2 },
  );
  const models = catalogue("claude-opus-5-5", "claude-opus-5-6");
  expect(succeedingModel(store, models, "claude-opus-5-5")).toBeUndefined();
});

test("resuming with a new version the account cannot open keeps the saved model and effort", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5");
    await harness.core.configure({ model: "claude-opus-5-5", effort: "high" });
    harness.core.unconfirmed = true;
    await harness.core.closePrincipalSession(harness.core.main);
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    harness.withdrawnModels.add("claude-opus-5-6");
    await harness.core.send("Resume");
    expect(harness.openedModels().at(-1)).toBe("claude-opus-5-5");
    expect(harness.core.conversation).toMatchObject({
      model: "claude-opus-5-5",
      effort: "high",
    });
    expect(harness.core.requestedModel()).toBe("claude-opus-5-6");
  } finally {
    await harness.cleanup();
  }
});

test("an older choice survives a dearer successor turning cheaper and a failed switch", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5", "claude-opus-6", "claude-sonnet-5-5");
    savePrices(harness.store, { "claude-opus-5-5": 4, "claude-opus-6": 9 });
    await harness.core.configure({ model: "claude-opus-5-5" });
    savePrices(harness.store, { "claude-opus-5-5": 4, "claude-opus-6": 4 });
    expect(harness.core.requestedModel()).toBe("claude-opus-5-5");
    harness.withdrawnModels.add("claude-sonnet-5-5");
    await expect(
      harness.core.configure({ model: "claude-sonnet-5-5" }),
    ).rejects.toThrow();
    expect(harness.core.requestedModel()).toBe("claude-opus-5-5");
  } finally {
    await harness.cleanup();
  }
});

test("choosing a version that cannot be opened fails and keeps the older choice", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    await harness.core.configure({ model: "claude-opus-5-5" });
    harness.withdrawnModels.add("claude-opus-5-6");
    await expect(
      harness.core.configure({ model: "claude-opus-5-6" }),
    ).rejects.toThrow();
    expect(harness.core.requestedModel()).toBe("claude-opus-5-5");
  } finally {
    await harness.cleanup();
  }
});

test("the fallback respects an allowed list that dropped the previous version", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5");
    await harness.core.configure({ model: "claude-opus-5-5" });
    await harness.core.send("First");
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    harness.core.setAvailability("session", {
      models: { claude: ["claude-opus-5-6"] },
    });
    harness.withdrawnModels.add("claude-opus-5-6");
    const opened = harness.openedModels().length;
    await harness.core.send("Second").catch(() => undefined);
    expect(harness.openedModels()).toHaveLength(opened);
  } finally {
    await harness.cleanup();
  }
});

test("a failed engine switch keeps the older choice, and returning falls back to the saved version", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    await harness.core.configure({ model: "claude-opus-5-5", effort: "high" });
    harness.store.setPreference(
      "engine-model-settings:codex",
      JSON.stringify({ model: "gpt-5.1", exact: true }),
    );
    harness.adapters.codex.failOpen = true;
    await expect(harness.core.switch("codex")).rejects.toThrow();
    expect(harness.core.requestedModel()).toBe("claude-opus-5-5");

    harness.adapters.codex.failOpen = false;
    await harness.core.switch("codex");
    harness.store.setPreference(
      "engine-model-settings:claude",
      JSON.stringify({ model: "claude-opus-5-5", effort: "high" }),
    );
    harness.withdrawnModels.add("claude-opus-5-6");
    await harness.core.switch("claude");
    expect(harness.core.conversation).toMatchObject({
      model: "claude-opus-5-5",
      effort: "high",
    });
    const opened = harness.openedModels().length;
    await harness.core.send("Hello");
    expect(harness.openedModels()).toHaveLength(opened);
    expect(
      JSON.parse(harness.store.preference("engine-model-settings:claude")!),
    ).toMatchObject({ automatic: false });
  } finally {
    await harness.cleanup();
  }
});

test("a session started with an older model keeps it", async () => {
  const harness = await setup();
  try {
    harness.offer("claude-opus-5-5", "claude-opus-5-6");
    const background = createCoordinator(
      harness.store,
      harness.core.conversation.workspace,
      harness.adapters,
      undefined,
      undefined,
      undefined,
      { engine: "claude", mode: "auto", model: "claude-opus-5-5" },
    );
    expect(background.requestedModel()).toBe("claude-opus-5-5");
  } finally {
    await harness.cleanup();
  }
});
