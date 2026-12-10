import { createCoordinator, type LocalCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { engines, type EngineId } from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

async function setup(engine: EngineId = "codex") {
  const f = await fixture();
  const workspace = await loadWorkspace(f.repo);
  const path = join(f.directory, "state/db");
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(path),
    workspace,
    adapters,
    undefined,
    undefined,
    undefined,
    { engine, mode: "auto" },
  );
  return { ...f, workspace, path, adapters, core };
}

test.each(engines)(
  "%s applies Plan and then Auto to the next native turn",
  async (engine) => {
    const f = await setup(engine);
    try {
      const adapter = f.adapters[engine];
      adapter.failOpen = true;
      await f.core.configure({ mode: "plan" });
      expect(adapter.sessions).toHaveLength(0);
      adapter.failOpen = false;
      await f.core.send("Plan the implementation");
      expect(adapter.sessions.at(-1)!.options.mode).toBe("plan");
      expect(adapter.sessions.at(-1)!.options.instructions).toContain(
        "Plan mode",
      );
      await f.core.configure({ mode: "auto" });
      expect(adapter.sessions).toHaveLength(1);
      await f.core.send("Implement the plan");
      expect(adapter.sessions.at(-1)!.options.mode).toBe("auto");
      expect(adapter.sessions.at(-1)!.options.instructions).not.toContain(
        "Plan mode",
      );
      expect(
        f.core
          .messages()
          .filter((row) => row.role === "user")
          .map((row) => row.text),
      ).toEqual(["Plan the implementation", "Implement the plan"]);
    } finally {
      await f.core.shutdown();
      await f.cleanup();
    }
  },
);

test("modes can be selected offline without opening a native session, and persist on restart", async () => {
  const f = await setup();
  let restored: LocalCoordinator | undefined;
  try {
    f.adapters.codex.failOpen = true;
    for (const mode of ["goal", "plan", "auto", "plan"] as const) {
      await f.core.configure({ mode });
      expect(f.core.conversation.mode).toBe(mode);
      expect(f.core.store.conversation(f.core.conversation.id)?.mode).toBe(
        mode,
      );
      expect(f.core.store.preference("mode")).toBe(mode);
      expect(f.adapters.codex.sessions).toHaveLength(0);
      expect(f.core.switching).toBe(false);
    }
    const id = f.core.conversation.id;
    await f.core.shutdown();
    restored = createCoordinator(new Store(f.path), f.workspace, f.adapters, id);
    expect(restored.conversation.mode).toBe("plan");
    f.adapters.codex.failOpen = false;
    await restored.send("Analyze the change");
    expect(f.adapters.codex.sessions.at(-1)!.options.mode).toBe("plan");
    expect(f.adapters.codex.sessions.at(-1)!.options.instructions).toContain(
      "Plan mode",
    );
  } finally {
    await restored?.shutdown();
    await f.core.shutdown();
    await f.cleanup();
  }
});

test("a mode change preserves model settings and history without requiring a fresh model catalogue", async () => {
  const f = await setup();
  try {
    await f.core.send("Keep this conversation");
    const previous = f.core.main;
    f.core.conversation.model = "existing-model";
    f.core.conversation.effort = "high";
    f.core.conversation.ultracode = true;
    const messages = f.core.messages();
    f.adapters.codex.failOpen = true;
    await f.core.configure({ mode: "plan" });
    expect(f.core.conversation).toMatchObject({
      mode: "plan",
      model: "existing-model",
      effort: "high",
      ultracode: true,
    });
    expect(f.core.messages()).toEqual(messages);
    expect(f.core.main).not.toBe(previous);
    expect(f.core.main.session).toBeUndefined();
    expect(f.adapters.codex.sessions).toHaveLength(1);
    expect(() => f.core.actor(previous.id)).toThrow();
    f.adapters.codex.failOpen = false;
    await f.core.send("Continue in Plan");
    expect(f.adapters.codex.sessions.at(-1)!.options).toMatchObject({
      mode: "plan",
      model: "existing-model",
      effort: "high",
      ultracode: true,
    });
  } finally {
    await f.core.shutdown();
    await f.cleanup();
  }
});

test("selecting the current mode leaves an ongoing turn intact; changing it interrupts and pauses Goal", async () => {
  const f = await setup();
  try {
    await f.core.configure({ mode: "goal" });
    f.adapters.codex.hold = true;
    const running = f.core.send("Finish the objective");
    await until(() => !!f.adapters.codex.sessions.at(-1)?.wait);
    const previous = f.core.main;
    await f.core.configure({ mode: "goal" });
    expect(f.core.main).toBe(previous);
    expect(f.core.main.busy).toBeTruthy();
    await f.core.configure({ mode: "plan" });
    await running;
    expect(f.core.conversation.mode).toBe("plan");
    expect(f.core.goalStatus()).toMatchObject({
      objective: "Finish the objective",
      status: "paused",
    });
    expect(f.core.main.busy).toBeFalsy();
    expect(f.adapters.codex.sessions).toHaveLength(1);
    f.adapters.codex.hold = false;
    await f.core.send("Analyze only");
    expect(f.adapters.codex.sessions.at(-1)!.options.mode).toBe("plan");
    expect(f.core.goalStatus()?.status).toBe("paused");
  } finally {
    await f.core.shutdown();
    await f.cleanup();
  }
});

test("mode selection retains the displayed model and its automatic selection preference", async () => {
  const f = await setup();
  try {
    await f.core.send("Establish a session");
    f.core.conversation.model = "fixture";
    const key = `automatic-model:${f.core.conversation.id}`;
    f.core.store.setPreference(key, "fixture");
    await f.core.configure({ mode: "plan" });
    expect(f.core.conversation.model).toBe("fixture");
    expect(f.core.store.preference(key)).toBe("fixture");
    expect(
      JSON.parse(f.core.store.preference("engine-model-settings:codex")!),
    ).toMatchObject({ model: "fixture", automatic: true });
  } finally {
    await f.core.shutdown();
    await f.cleanup();
  }
});

test("leaving an idle Goal pauses its objective and legacy code selects Auto", async () => {
  const f = await setup();
  try {
    await f.core.configure({ mode: "goal" });
    f.core.conversation.goal = {
      objective: "Existing objective",
      status: "active",
      turns: 1,
    };
    await f.core.configure({ mode: "code" });
    expect(f.core.conversation.mode).toBe("auto");
    expect(f.core.goalStatus()?.status).toBe("paused");
    expect(
      f.core.store.conversation(f.core.conversation.id)?.goal?.status,
    ).toBe("paused");
  } finally {
    await f.core.shutdown();
    await f.cleanup();
  }
});

test("invalid modes and unreconciled turns cannot change the selected mode", async () => {
  const f = await setup();
  try {
    await expect(
      f.core.configure({ mode: "invalid" as "plan" }),
    ).rejects.toThrow();
    f.core.main.state = "unknown";
    await expect(f.core.configure({ mode: "plan" })).rejects.toThrow();
    expect(f.core.conversation.mode).toBe("auto");
    expect(f.adapters.codex.sessions).toHaveLength(0);
    f.core.main.state = "idle";
  } finally {
    await f.core.shutdown();
    await f.cleanup();
  }
});
