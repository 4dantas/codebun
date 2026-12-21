import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type {
  EngineId,
  EventSink,
  ModelOption,
  SessionOptions,
} from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { runLocalCommand as command } from "../src/composition/local-commands";
import type { Modal } from "../src/presentation/commands/commands";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { FakeAdapter, fixture, until } from "./helpers";

class PickerAdapter extends FakeAdapter {
  catalog: ModelOption[];
  constructor(engine: EngineId) {
    super(engine);
    this.catalog = [
      {
        id: `${engine}-standard`,
        name: "Standard",
        efforts: ["low", "medium"],
        defaultEffort: "medium",
        isDefault: true,
      },
      {
        id: `${engine}-deep`,
        name: "Deep",
        efforts: ["low", "medium", "xhigh"],
        defaultEffort: "medium",
      },
      { id: `${engine}-plain`, name: "Plain", efforts: [] },
    ];
  }
  override async open(options: SessionOptions, sink: EventSink) {
    const session = await super.open(options, sink);
    const selected =
      this.catalog.find((model) => model.id === options.model) ||
      this.catalog[0]!;
    session.capabilities = {
      ...session.capabilities,
      models: this.catalog.map((model) => model.id),
      modelOptions: this.catalog,
      selectedModel: selected.id,
      effort: options.ultracode
        ? selected.efforts.at(-1)
        : options.effort || selected.defaultEffort,
      ultracode: !!options.ultracode,
    };
    return session;
  }
}

async function setup() {
  const sandbox = await fixture();
  const adapters = {
    codex: new PickerAdapter("codex"),
    claude: new PickerAdapter("claude"),
    antigravity: new PickerAdapter("antigravity"),
    cursor: new PickerAdapter("cursor"),
    opencode: new PickerAdapter("opencode"),
  };
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const opened: { path: string; resume?: string }[] = [];
  const ui = {
    modal: (_: Modal) => {},
    selectTask: (_: string) => {},
    open: async (path: string, resume?: string) => {
      opened.push({ path, resume });
    },
    quit: async () => {},
    login: async () => {},
    files: () => {},
  };
  async function picker(line: string) {
    let modal: Modal | undefined;
    await command(core, line, {
      ...ui,
      modal: (value) => {
        modal = value;
      },
    });
    expect(modal).toBeDefined();
    return modal!;
  }
  async function cleanup() {
    await core.shutdown();
    await sandbox.cleanup();
  }
  return { ...sandbox, adapters, core, opened, picker, cleanup };
}

test("pickers preselect the current native settings and accepting them leaves the session and workspace intact", async () => {
  const harness = await setup();
  try {
    await harness.core.switch("claude");
    await harness.core.configure({
      model: "claude-deep",
      effort: "xhigh",
      mode: "plan",
      ultracode: true,
    });
    const session = harness.core.main.session;
    const generation = harness.core.conversation.generation;
    const before = structuredClone(harness.core.conversation);
    const expected: Record<string, string> = {
      "/agent": "claude",
      "/model": "claude-deep",
      "/effort": "xhigh",
      "/mode": "plan",
      "/ultracode": "on",
      "/workspace": `root:${harness.core.conversation.workspace.activeRootId}`,
      "/sessions": harness.core.conversation.id,
    };
    for (const [name, value] of Object.entries(expected)) {
      const menu = await harness.picker(name);
      expect(menu.selectedValue).toBe(value);
      expect(menu.choices?.some((choice) => choice.value === value)).toBe(true);
      await menu.choose?.(value);
    }
    expect(harness.core.main.session).toBe(session);
    expect(harness.core.conversation.generation).toBe(generation);
    expect(harness.core.conversation).toEqual(before);
    expect(harness.opened).toEqual([]);
    expect(
      Object.values(harness.adapters)
        .flatMap((adapter) => adapter.sessions)
        .every((session) => session.prompts.length === 0),
    ).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

test("effort reflects Ultracode's effective xhigh while confirming it preserves the lower saved effort", async () => {
  const harness = await setup();
  try {
    await harness.core.configure({
      model: "codex-deep",
      effort: "low",
      ultracode: true,
    });
    const session = harness.core.main.session;
    const menu = await harness.picker("/effort");
    expect(menu.selectedValue).toBe("xhigh");
    await menu.choose?.("xhigh");
    expect(harness.core.conversation.effort).toBe("low");
    expect(harness.core.conversation.ultracode).toBe(true);
    expect(harness.core.main.session).toBe(session);
    await menu.choose?.("medium");
    await until(
      () => harness.core.conversation.effort === "medium" && !harness.core.switching,
    );
    expect(harness.core.conversation.ultracode).toBe(true);
    expect((await harness.picker("/effort")).selectedValue).toBe("xhigh");
    const ultra = await harness.picker("/ultracode");
    await ultra.choose?.("off");
    await until(() => !harness.core.conversation.ultracode && !harness.core.switching);
    expect((await harness.picker("/effort")).selectedValue).toBe("medium");
  } finally {
    await harness.cleanup();
  }
});

test("selection uses canonical native model and defaults, maps legacy modes and does not invent unsupported effort", async () => {
  const harness = await setup();
  try {
    await harness.core.modelOptions();
    harness.core.conversation.model = "provider-default-alias";
    expect((await harness.picker("/model")).selectedValue).toBe("codex-standard");
    expect((await harness.picker("/effort")).selectedValue).toBe("medium");
    harness.core.conversation.mode = "code";
    expect((await harness.picker("/mode")).selectedValue).toBe("auto");
    const models = await harness.picker("/model");
    await models.choose?.("codex-plain");
    await until(
      () => harness.core.conversation.model === "codex-plain" && !harness.core.switching,
    );
    const effort = await harness.picker("/effort");
    expect(effort.selectedValue).toBeUndefined();
    expect(effort.choices).toEqual([]);
    expect((await harness.picker("/ultracode")).selectedValue).toBe("off");
  } finally {
    await harness.cleanup();
  }
});

test("confirming the current agent still connects when its native session has not opened", async () => {
  const harness = await setup();
  try {
    expect(harness.core.main.session).toBeUndefined();
    const menu = await harness.picker("/agent");
    expect(menu.selectedValue).toBe("codex");
    await menu.choose?.("codex");
    await until(() => !!harness.core.main.session && !harness.core.switching);
    expect(harness.adapters.codex.sessions).toHaveLength(1);
    expect(harness.adapters.codex.sessions[0]!.prompts).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("asynchronous menus publish a loading ID and replace only that same menu", async () => {
  const harness = await setup();
  try {
    const seen = new Set<string>();
    for (const name of ["/agent", "/workspace", "/model"]) {
      const updates: Modal[] = [];
      const pending = command(harness.core, name, {
        modal: (value) => {
          updates.push(value);
        },
        selectTask: () => {},
        open: async () => {},
        quit: async () => {},
        login: async () => {},
        files: () => {},
      });
      const loading = updates[0]!;
      expect(loading?.id).toBeDefined();
      expect(loading.replaceId).toBeUndefined();
      expect(loading.choices).toBeUndefined();
      expect(seen.has(loading.id!)).toBe(false);
      seen.add(loading.id!);
      await pending;
      const ready = updates.at(-1)!;
      expect(ready.id).toBe(loading.id);
      expect(ready.replaceId).toBe(loading.id);
      expect(ready.choices?.length).toBeGreaterThan(0);
    }
  } finally {
    await harness.cleanup();
  }
});

test("a failed agent probe returns an actionable error tied to its original modal ID", async () => {
  const harness = await setup();
  try {
    harness.adapters.codex.probe = async () => {
      throw new Error("Agent probe temporarily unavailable");
    };
    const updates: Modal[] = [];
    await expect(
      command(harness.core, "/agent", {
        modal: (value) => {
          updates.push(value);
        },
        selectTask: () => {},
        open: async () => {},
        quit: async () => {},
        login: async () => {},
        files: () => {},
      }),
    ).rejects.toThrow("Agent probe temporarily unavailable");
    expect(updates).toHaveLength(2);
    expect(updates[1]!.replaceId).toBe(updates[0]!.id);
    expect(updates[1]!.text).toContain("Agent probe temporarily unavailable");
    expect(updates[1]!.text).toContain("Tente de novo");
    expect(harness.core.main.session).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});
