import { createCoordinator, type LocalCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { deferred } from "../src/adapters/engines/rpc";
import { AuthenticationRequiredError } from "../src/application/authentication";
import type {
  AgentUsage,
  EngineId,
  EventSink,
  ModelOption,
  SessionOptions,
} from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { FakeAdapter, fakeAdapters, fixture, until } from "./helpers";

class CatalogAdapter extends FakeAdapter {
  readUsage?: (cwd: string) => Promise<AgentUsage>;
  resolvedModel?: string;
  catalog: ModelOption[];
  constructor(engineId: EngineId) {
    super(engineId);
    this.catalog = [
      {
        id: `${engineId}-standard`,
        name: "Standard",
        efforts: ["low", "high"],
        defaultEffort: "low",
        isDefault: true,
      },
      {
        id: `${engineId}-deep`,
        name: "Deep",
        efforts: ["medium", "high"],
        defaultEffort: "medium",
        supportsThinking: true,
      },
      { id: `${engineId}-plain`, name: "Plain", efforts: [] },
    ];
  }
  override async open(options: SessionOptions, sink: EventSink) {
    const session = await super.open(options, sink);
    const selected =
      this.catalog.find(
        (model) => model.id === (this.resolvedModel || options.model),
      ) || this.catalog[0]!;
    session.capabilities = {
      ...session.capabilities,
      models: this.catalog.map((model) => model.id),
      modelOptions: this.catalog,
      selectedModel: selected.id,
      effort: options.effort || selected.defaultEffort,
      ultracode: options.ultracode ?? false,
    };
    return session;
  }
}

async function openSettingsFixture() {
  const settingsFixture = await fixture();
  const workspace = await loadWorkspace(settingsFixture.repo);
  const path = join(settingsFixture.directory, "state/db");
  const adapters = {
    codex: new CatalogAdapter("codex"),
    claude: new CatalogAdapter("claude"),
    antigravity: new CatalogAdapter("antigravity"),
    cursor: new CatalogAdapter("cursor"),
    opencode: new CatalogAdapter("opencode"),
    "acp:qwen-code": new CatalogAdapter("acp:qwen-code"),
    "acp:kimi-code": new CatalogAdapter("acp:kimi-code"),
  };
  const core = createCoordinator(new Store(path), workspace, adapters);
  return { ...settingsFixture, workspace, path, adapters, core };
}

function usageReport(engine: EngineId, usedPercent = 25): AgentUsage {
  return {
    engine,
    checkedAt: "2026-11-06T12:00:00.000Z",
    status: "available",
    source: "native fixture",
    windows: [{ name: "Session", usedPercent }],
  };
}

test("startup discovery and simultaneous model-picker requests share one native session", async () => {
  const settingsFixture = await openSettingsFixture();
  const allowSessionOpen = deferred<void>();
  const openOriginalSession = settingsFixture.adapters.codex.open.bind(settingsFixture.adapters.codex);
  let openAttempts = 0;
  settingsFixture.adapters.codex.open = async (options, sink) => {
    openAttempts++;
    await allowSessionOpen.promise;
    return openOriginalSession(options, sink);
  };
  try {
    const startupRequest = settingsFixture.core.modelOptions();
    const pickerRequest = settingsFixture.core.modelOptions();
    const repeatedPickerRequest = settingsFixture.core.modelOptions();
    expect(pickerRequest).toBe(startupRequest);
    expect(repeatedPickerRequest).toBe(startupRequest);
    await until(() => openAttempts === 1);
    expect(settingsFixture.adapters.codex.sessions).toHaveLength(0);
    allowSessionOpen.resolve();
    const catalogues = await Promise.all([startupRequest, pickerRequest, repeatedPickerRequest]);
    expect(catalogues).toEqual([
      settingsFixture.adapters.codex.catalog,
      settingsFixture.adapters.codex.catalog,
      settingsFixture.adapters.codex.catalog,
    ]);
    expect(openAttempts).toBe(1);
    expect(settingsFixture.adapters.codex.sessions).toHaveLength(1);
    expect(settingsFixture.adapters.codex.sessions[0]!.prompts).toHaveLength(0);
    expect(await settingsFixture.core.modelOptions()).toEqual(settingsFixture.adapters.codex.catalog);
    expect(openAttempts).toBe(1);
  } finally {
    allowSessionOpen.resolve();
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("a cached model and effort open the requested native session without a discovery session", async () => {
  const settingsFixture = await openSettingsFixture();
  let resumed: LocalCoordinator | undefined;
  try {
    const originalCatalogue = await settingsFixture.core.modelOptions();
    await settingsFixture.core.shutdown();
    resumed = createCoordinator(new Store(settingsFixture.path), settingsFixture.workspace, settingsFixture.adapters);
    expect(resumed.cachedModels("codex")).toEqual(originalCatalogue);
    expect(resumed.main.session).toBeUndefined();

    const addedModel = { id: "codex-new", name: "New", efforts: ["medium"] };
    settingsFixture.adapters.codex.catalog = [...originalCatalogue, addedModel];
    const sessionCountBeforeConfigure = settingsFixture.adapters.codex.sessions.length;
    await resumed.configure({ model: "codex-deep", effort: "high" });
    expect(settingsFixture.adapters.codex.sessions).toHaveLength(sessionCountBeforeConfigure + 1);
    expect(settingsFixture.adapters.codex.sessions.at(-1)?.options).toMatchObject({ model: "codex-deep", effort: "high" });
    expect(resumed.cachedModels("codex")).toContainEqual(addedModel);
  } finally {
    await resumed?.shutdown();
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("a stale cached model is rejected before committing settings and the catalogue is repaired", async () => {
  const settingsFixture = await openSettingsFixture();
  let resumed: LocalCoordinator | undefined;
  try {
    const originalCatalogue = await settingsFixture.core.modelOptions();
    await settingsFixture.core.shutdown();
    resumed = createCoordinator(new Store(settingsFixture.path), settingsFixture.workspace, settingsFixture.adapters);
    const originalConversation = structuredClone(resumed.conversation);
    settingsFixture.adapters.codex.catalog = originalCatalogue.filter(({ id }) => id !== "codex-deep");
    await expect(resumed.configure({ model: "codex-deep", effort: "high" })).rejects.toThrow();
    expect(resumed.conversation).toEqual(originalConversation);
    expect(resumed.main.session).toBeUndefined();
    expect(resumed.cachedModels("codex")).toEqual(settingsFixture.adapters.codex.catalog);
  } finally {
    await resumed?.shutdown();
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("model and effort choices come from the native catalogue and are persisted with Ultracode", async () => {
  const settingsFixture = await openSettingsFixture();
  let restored: LocalCoordinator | undefined;
  try {
    expect(await settingsFixture.core.modelOptions()).toEqual(settingsFixture.adapters.codex.catalog);
    expect(settingsFixture.core.selectedModel()?.id).toBe("codex-standard");
    await settingsFixture.core.configure({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    expect(settingsFixture.core.selectedModel()?.id).toBe("codex-deep");
    const configuredSession = settingsFixture.adapters.codex.sessions.at(-1)!;
    expect(configuredSession.options).toMatchObject({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    expect(configuredSession.prompts).toHaveLength(0);
    const conversationId = settingsFixture.core.conversation.id;
    expect(settingsFixture.core.store.conversation(conversationId)).toMatchObject({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await settingsFixture.core.shutdown();
    restored = createCoordinator(new Store(settingsFixture.path), settingsFixture.workspace, settingsFixture.adapters, {
      resumeId: conversationId,
    });
    expect(restored.conversation).toMatchObject({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await restored.modelOptions();
    expect(settingsFixture.adapters.codex.sessions.at(-1)!.options).toMatchObject({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    expect(
      settingsFixture.adapters.codex.sessions.every(
        (session) => session.prompts.length === 0,
      ),
    ).toBe(true);
  } finally {
    await restored?.shutdown();
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("unsupported model, effort and Ultracode choices leave the current native session intact", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    await settingsFixture.core.modelOptions();
    const principal = settingsFixture.core.main;
    const session = principal.session;
    const sessionCount = settingsFixture.adapters.codex.sessions.length;
    await expect(settingsFixture.core.configure({ model: "made-up-model" })).rejects.toThrow(
      /modelo/i,
    );
    await expect(
      settingsFixture.core.configure({ effort: "invented-effort" }),
    ).rejects.toThrow(/esforço/i);
    await expect(
      settingsFixture.core.configure({ model: "codex-plain", ultracode: true }),
    ).rejects.toThrow(/ultracode/i);
    expect(settingsFixture.core.main).toBe(principal);
    expect(settingsFixture.core.main.session).toBe(session);
    expect(settingsFixture.adapters.codex.sessions).toHaveLength(sessionCount);
    expect(settingsFixture.adapters.codex.sessions[0]!.prompts).toHaveLength(0);
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("a model change clears incompatible effort and Ultracode and switching providers does not copy foreign settings", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    await settingsFixture.core.configure({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await settingsFixture.core.configure({ model: "codex-plain" });
    expect(settingsFixture.core.conversation.model).toBe("codex-plain");
    expect(settingsFixture.core.conversation.effort).toBeUndefined();
    expect(settingsFixture.core.conversation.ultracode).toBe(false);
    expect(settingsFixture.adapters.codex.sessions.at(-1)!.options.effort).toBeUndefined();
    await settingsFixture.core.configure({
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await settingsFixture.core.switch("claude");
    expect(settingsFixture.core.selectedModel()?.id).toBe("claude-standard");
    expect(settingsFixture.core.conversation.effort).toBeUndefined();
    expect(settingsFixture.core.conversation.ultracode).toBe(false);
    expect(settingsFixture.adapters.claude.sessions.at(-1)!.options.effort).toBeUndefined();
    expect(settingsFixture.adapters.claude.sessions.at(-1)!.options.model).toBeUndefined();
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("a failed native reconfiguration rolls back settings and keeps the original principal usable", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    await settingsFixture.core.configure({ model: "codex-standard", effort: "low" });
    const principal = settingsFixture.core.main;
    const previous = structuredClone(settingsFixture.core.conversation);
    settingsFixture.adapters.codex.failOpen = true;
    await expect(
      settingsFixture.core.configure({
        model: "codex-deep",
        effort: "high",
        ultracode: true,
      }),
    ).rejects.toThrow("Cannot connect");
    expect(settingsFixture.core.main).toBe(principal);
    expect(settingsFixture.core.conversation).toEqual(previous);
    expect(settingsFixture.core.store.conversation(previous.id)).toEqual(previous);
    settingsFixture.adapters.codex.failOpen = false;
    expect(await settingsFixture.core.send("Keep using the previous configuration")).toBe(
      true,
    );
    expect(settingsFixture.adapters.codex.sessions.at(-1)!.prompts).toHaveLength(1);
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("switching agents after reopening restores each agent's own model and effort", async () => {
  const settingsFixture = await openSettingsFixture();
  let resumed: LocalCoordinator | undefined;
  try {
    await settingsFixture.core.configure({ model: "codex-deep", effort: "high" });
    await settingsFixture.core.switch("claude");
    await settingsFixture.core.configure({ model: "claude-deep", effort: "medium" });
    const conversationId = settingsFixture.core.conversation.id;
    await settingsFixture.core.shutdown();

    resumed = createCoordinator(new Store(settingsFixture.path), settingsFixture.workspace, settingsFixture.adapters, {
      resumeId: conversationId,
    });
    expect(await resumed.send("Continue on Claude")).toBe(true);
    expect(settingsFixture.adapters.claude.sessions.at(-1)!.options).toMatchObject({ model: "claude-deep", effort: "medium" });
    await resumed.switch("codex");
    expect(settingsFixture.adapters.codex.sessions.at(-1)!.options).toMatchObject({ model: "codex-deep", effort: "high" });
    await resumed.switch("claude");
    expect(settingsFixture.adapters.claude.sessions.at(-1)!.options).toMatchObject({ model: "claude-deep", effort: "medium" });
  } finally {
    await resumed?.shutdown();
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("automatic model follows the engine across switches and retains the chosen effort", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    expect(await settingsFixture.core.send("First turn")).toBe(true);
    expect(settingsFixture.core.conversation.model).toBe("codex-standard");
    expect(settingsFixture.core.requestedModel()).toBeUndefined();
    await settingsFixture.core.configure({ effort: "high" });
    await settingsFixture.core.configure({ ultracode: true });
    await settingsFixture.core.configure({ ultracode: false });
    expect(settingsFixture.core.conversation.effort).toBe("high");
    await settingsFixture.core.switch("claude");
    settingsFixture.adapters.codex.resolvedModel = "codex-deep";
    await settingsFixture.core.switch("codex");
    expect(settingsFixture.adapters.codex.sessions.at(-1)!.options).toMatchObject({ model: undefined, effort: "high" });
    expect(settingsFixture.core.conversation.model).toBe("codex-deep");
    expect(settingsFixture.core.requestedModel()).toBeUndefined();
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("a rejected saved switch falls back, while a rejected explicit switch leaves preferences intact", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    settingsFixture.core.store.setPreference("engine-model-settings:claude", JSON.stringify({ model: "retired", effort: "high" }));
    const openOriginalSession = settingsFixture.adapters.claude.open.bind(settingsFixture.adapters.claude);
    settingsFixture.adapters.claude.open = async (options, sink) => {
      if (options.model === "retired") throw new Error("Retired model");
      return openOriginalSession(options, sink);
    };
    await expect(settingsFixture.core.switch("claude", { mode: "auto", model: "retired" })).rejects.toThrow("Retired model");
    expect(settingsFixture.core.conversation.engine).toBe("codex");
    expect(settingsFixture.core.store.preference("engine-model-settings:claude")).toContain("retired");

    expect(await settingsFixture.core.send("Use Codex first")).toBe(true);
    await settingsFixture.core.switch("claude");
    expect(settingsFixture.core.conversation).toMatchObject({ engine: "claude", model: "claude-standard", effort: undefined });
    expect(settingsFixture.core.requestedModel()).toBeUndefined();
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("the current model reflects the canonical choice reported by the native session", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    await settingsFixture.core.modelOptions();
    settingsFixture.adapters.codex.resolvedModel = "codex-deep";
    await settingsFixture.core.configure({ model: "codex-standard" });
    expect(settingsFixture.core.main.session!.capabilities.selectedModel).toBe("codex-deep");
    expect(settingsFixture.core.selectedModel()?.id).toBe("codex-deep");
    expect(settingsFixture.core.conversation.model).toBe("codex-deep");
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("legacy native model lists expose no invented effort levels or Ultracode capability", async () => {
  const settingsFixture = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(settingsFixture.directory, "state/db")),
    await loadWorkspace(settingsFixture.repo),
    adapters,
  );
  try {
    expect(await core.modelOptions()).toEqual([
      { id: "fixture", name: "fixture", efforts: [] },
    ]);
    await expect(core.configure({ effort: "high" })).rejects.toThrow(
      /esforço/i,
    );
    await expect(core.configure({ ultracode: true })).rejects.toThrow(
      /ultracode/i,
    );
    expect(adapters.codex.sessions).toHaveLength(1);
    expect(adapters.codex.sessions[0]!.prompts).toHaveLength(0);
  } finally {
    await core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("usage refresh starts all providers concurrently, streams partial results and isolates failures without model actions", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    await settingsFixture.core.configure({ model: "codex-deep", effort: "high" });
    const principal = settingsFixture.core.main;
    const originalConversation = structuredClone(settingsFixture.core.conversation);
    const sessions = Object.values(settingsFixture.adapters).map(
      (adapter) => adapter.sessions.length,
    );
    const usageRequests: { engine: EngineId; cwd: string }[] = [];
    const pendingUsageReports: Record<EngineId, ReturnType<typeof deferred<AgentUsage>>> = {
      codex: deferred<AgentUsage>(),
      claude: deferred<AgentUsage>(),
      antigravity: deferred<AgentUsage>(),
      cursor: deferred<AgentUsage>(),
      opencode: deferred<AgentUsage>(),
      "acp:qwen-code": deferred<AgentUsage>(),
      "acp:kimi-code": deferred<AgentUsage>(),
    };
    for (const adapter of Object.values(settingsFixture.adapters))
      adapter.readUsage = (cwd) => {
        usageRequests.push({ engine: adapter.id, cwd });
        return pendingUsageReports[adapter.id].promise;
      };
    const refresh = settingsFixture.core.refreshUsage();
    expect(settingsFixture.core.refreshUsage()).toBe(refresh);
    expect(usageRequests.map((item) => item.engine)).toEqual([
      "codex",
      "claude",
      "antigravity",
      "cursor",
      "opencode",
      "acp:qwen-code",
      "acp:kimi-code",
    ]);
    expect(usageRequests.every((item) => item.cwd === settingsFixture.repo)).toBe(true);
    expect(settingsFixture.core.usageLoading).toBe(true);
    expect(settingsFixture.core.usageReports).toHaveLength(0);
    pendingUsageReports.claude.resolve(usageReport("claude", 63));
    await until(() => settingsFixture.core.usageReports.length === 1);
    expect(settingsFixture.core.usageReports[0]!.windows[0]!.usedPercent).toBe(63);
    expect(settingsFixture.core.usageLoading).toBe(true);
    pendingUsageReports.codex.reject(new Error("Native status endpoint failed"));
    await until(() => settingsFixture.core.usageReports.length === 2);
    expect(
      settingsFixture.core.usageReports.find((item) => item.engine === "codex")?.status,
    ).toBe("error");
    pendingUsageReports.antigravity.reject(new AuthenticationRequiredError("antigravity", "Antigravity"));
    pendingUsageReports.opencode.resolve(usageReport("opencode", 20));
    pendingUsageReports.cursor.resolve(usageReport("cursor", 25));
    pendingUsageReports["acp:qwen-code"].resolve(usageReport("acp:qwen-code"));
    pendingUsageReports["acp:kimi-code"].resolve(usageReport("acp:kimi-code"));
    const reports = await refresh;
    expect(reports.map((item) => item.status)).toEqual([
      "error",
      "available",
      "login-required",
      "available",
      "available",
      "available",
      "available",
    ]);
    expect(settingsFixture.core.usageReports.map((item) => item.engine)).toEqual([
      "codex",
      "claude",
      "antigravity",
      "cursor",
      "opencode",
      "acp:qwen-code",
      "acp:kimi-code",
    ]);
    expect(settingsFixture.core.usageLoading).toBe(false);
    expect(settingsFixture.core.main).toBe(principal);
    expect(settingsFixture.core.conversation).toEqual(originalConversation);
    expect(
      Object.values(settingsFixture.adapters).map((adapter) => adapter.sessions.length),
    ).toEqual(sessions);
    expect(
      Object.values(settingsFixture.adapters)
        .flatMap((adapter) => adapter.sessions)
        .every((session) => session.prompts.length === 0),
    ).toBe(true);
    expect(settingsFixture.core.messages()).toHaveLength(0);
    expect(settingsFixture.core.loginRequests).toHaveLength(0);
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("usage marks missing native endpoints unavailable and missing authentication separately", async () => {
  const settingsFixture = await openSettingsFixture();
  try {
    const probe = settingsFixture.adapters.claude.probe.bind(settingsFixture.adapters.claude);
    settingsFixture.adapters.claude.probe = async () => ({
      ...(await probe()),
      authenticated: false,
    });
    const reports = await settingsFixture.core.refreshUsage();
    expect(reports.find((item) => item.engine === "codex")?.status).toBe(
      "unavailable",
    );
    expect(reports.find((item) => item.engine === "claude")?.status).toBe(
      "login-required",
    );
    expect(reports.every((item) => item.windows.length === 0)).toBe(true);
    expect(
      Object.values(settingsFixture.adapters).every(
        (adapter) => adapter.sessions.length === 0,
      ),
    ).toBe(true);
  } finally {
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});

test("a new conversation starts with the last mode, model, effort and Ultracode; a rejected saved model falls back to the native default", async () => {
  const settingsFixture = await openSettingsFixture();
  let newConversation: LocalCoordinator | undefined;
  let fallbackConversation: LocalCoordinator | undefined;
  try {
    await settingsFixture.core.configure({
      mode: "plan",
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await settingsFixture.core.shutdown();
    newConversation = createCoordinator(new Store(settingsFixture.path), settingsFixture.workspace, settingsFixture.adapters);
    expect(newConversation.conversation.id).not.toBe(settingsFixture.core.conversation.id);
    expect(newConversation.conversation).toMatchObject({
      engine: "codex",
      mode: "plan",
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await newConversation.modelOptions();
    expect(settingsFixture.adapters.codex.sessions.at(-1)!.options).toMatchObject({
      mode: "plan",
      model: "codex-deep",
      effort: "high",
      ultracode: true,
    });
    await newConversation.shutdown();
    const strictCodexAdapter = new CatalogAdapter("codex");
    strictCodexAdapter.catalog = strictCodexAdapter.catalog.filter(
      (model) => model.id !== "codex-deep",
    );
    const openOriginalSession = strictCodexAdapter.open.bind(strictCodexAdapter);
    strictCodexAdapter.open = async (options, sink) => {
      if (
        options.model &&
        !strictCodexAdapter.catalog.some((model) => model.id === options.model)
      )
        throw new Error("Modelo não anunciado.");
      return openOriginalSession(options, sink);
    };
    fallbackConversation = createCoordinator(new Store(settingsFixture.path), settingsFixture.workspace, {
      ...settingsFixture.adapters,
      codex: strictCodexAdapter,
    });
    await fallbackConversation.modelOptions();
    expect(fallbackConversation.selectedModel()?.id).toBe("codex-standard");
    expect(fallbackConversation.conversation).toMatchObject({
      mode: "plan",
      model: "codex-standard",
      ultracode: false,
    });
    expect(fallbackConversation.conversation.effort).toBeUndefined();
    expect(
      fallbackConversation.messages().some((message) => message.text.includes("padrão nativo")),
    ).toBe(true);
    expect(
      JSON.parse(fallbackConversation.store.preference("engine-model-settings:codex")!),
    ).toMatchObject({ model: "codex-standard" });
    strictCodexAdapter.failOpen = true;
    await expect(fallbackConversation.configure({ model: "codex-plain" })).rejects.toThrow(
      "Cannot connect",
    );
    expect(fallbackConversation.conversation.model).toBe("codex-standard");
  } finally {
    await fallbackConversation?.shutdown();
    await newConversation?.shutdown();
    await settingsFixture.core.shutdown();
    await settingsFixture.cleanup();
  }
});
