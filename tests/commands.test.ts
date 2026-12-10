import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { t } from "../src/i18n/core";
import { Store } from "../src/adapters/storage/store";
import { runLocalCommand as command } from "../src/composition/local-commands";
import type { Modal } from "../src/presentation/commands/commands";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

test("task commands require an ID and search presents the matching message", async () => {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    adapters,
  );
  const modals: Modal[] = [];
  const interfaceActions = {
    modal: (modal: Modal) => {
      modals.push(modal);
    },
    selectTask: () => {},
    open: async () => {},
    quit: async () => {},
    login: async () => {},
    files: () => {},
  };
  try {
    adapters.claude.hold = true;
    const task = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Analyze",
    });
    await until(() => !!adapters.claude.sessions[0]?.wait);
    await expect(command(core, "/stop", interfaceActions)).rejects.toThrow("Use /stop ID.");
    await expect(command(core, "/diff", interfaceActions)).rejects.toThrow("Use /diff ID.");
    await expect(command(core, "/review", interfaceActions)).rejects.toThrow(
      "Use /review ID.",
    );
    expect(core.tasks[0]!.state).toBe("running");
    await expect(command(core, "/search", interfaceActions)).rejects.toThrow(
      "Use /search texto.",
    );
    await expect(command(core, "/mcp import", interfaceActions)).rejects.toThrow(
      "arquivo.json",
    );
    await expect(command(core, "/history abc", interfaceActions)).rejects.toThrow(
      "/history ID",
    );
    await command(core, `/stop ${task.id.slice(0, 8)}`, interfaceActions);
    await until(() => core.tasks[0]!.state === "cancelled");
    await core.send("find me later");
    await command(core, "/search later", interfaceActions);
    expect(modals.at(-1)!.text).toContain("find me later");
    expect(modals.at(-1)!.text).not.toContain("{");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("/goal remove and /goal clear remove the current goal", async () => {
  const sandbox = await fixture();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    fakeAdapters(),
  );
  const interfaceActions = { modal: () => {}, selectTask: () => {}, open: async () => {}, quit: async () => {}, login: async () => {}, files: () => {} };
  try {
    await core.configure({ mode: "goal" });
    core.conversation.goal = { objective: "Finish this objective", status: "paused", turns: 0 };
    await command(core, "/goal remove", interfaceActions);
    expect(core.conversation.goal).toBeUndefined();
    await core.configure({ mode: "goal" });
    core.conversation.goal = { objective: "Another objective", status: "paused", turns: 0 };
    await command(core, "/goal clear", interfaceActions);
    expect(core.conversation.goal).toBeUndefined();
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("commands removed with the terminal interface report an unknown command", async () => {
  const sandbox = await fixture();
  const core = createCoordinator(
    new Store(join(sandbox.directory, "state/db")),
    await loadWorkspace(sandbox.repo),
    fakeAdapters(),
  );
  const interfaceActions = { modal: () => {}, selectTask: () => {}, open: async () => {}, quit: async () => {}, login: async () => {}, files: () => {} };
  try {
    for (const line of ["/voice", "/ide", "/exit"])
      await expect(command(core, line, interfaceActions)).rejects.toThrow(t("cmd.notFound"));
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
