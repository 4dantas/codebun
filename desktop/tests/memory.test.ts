import { setCoreLocale } from "../../src/i18n/core";
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createCoordinator } from "../../src/composition/local-coordinator";
import { Store } from "../../src/adapters/storage/store";
import { loadWorkspace } from "../../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { memoryStore } from "../../src/adapters/memory/context";
import {
  maintainMemory,
  memoryHandlers,
  dropTasksLeftovers,
  nextMemoryMaintenance,
} from "../src/host/services/memory";

async function setup() {
  setCoreLocale("en");
  const harness = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(harness.directory, "state/db")),
    await loadWorkspace(harness.repo),
    adapters,
  );
  let resumed = 0;
  const handlers = memoryHandlers(
    () => core,
    () => {
      resumed++;
    },
  );
  return {
    f: harness,
    core,
    adapters,
    handlers,
    resumed: () => resumed,
    close: async () => {
      await core.shutdown();
      await harness.cleanup();
      setCoreLocale("pt");
    },
  };
}

test("memory commands save, edit, delete, isolate scopes and reject stale revisions", async () => {
  const fixture = await setup();
  try {
    expect(
      (await fixture.handlers.memoryList({ scope: "project" })).notes,
    ).toEqual([]);
    const saved = await fixture.handlers.memorySave({
      scope: "project",
      summary: "Bun",
      body: "Use bun",
    });
    const note = saved.notes[0]!;
    expect(note.session).toBe(fixture.core.conversation.id);
    expect(note.sessionTitle).toBe(fixture.core.conversation.title);
    await fixture.handlers.memorySave({
      scope: "project",
      id: note.id,
      summary: "Bun scripts",
      body: "Use bun run",
      revision: note.updatedAt,
    });
    expect(() =>
      fixture.handlers.memoryForget({
        scope: "project",
        id: note.id,
        revision: note.updatedAt,
      }),
    ).toThrow("changed");
    expect(() =>
      fixture.handlers.memorySave({
        scope: "project",
        id: note.id,
        summary: "Overwrite",
        body: "",
        revision: note.updatedAt,
      }),
    ).toThrow("changed");
    const current = (await fixture.handlers.memoryList({ scope: "project" }))
      .notes[0]!;
    await fixture.handlers.memoryForget({
      scope: "project",
      id: note.id,
      revision: current.updatedAt,
    });
    expect(
      (await fixture.handlers.memoryList({ scope: "project" })).notes,
    ).toEqual([]);
    await fixture.handlers.memorySave({
      scope: "user",
      summary: "Global preference",
      body: "",
    });
    expect(
      (await fixture.handlers.memoryList({ scope: "project" })).notes,
    ).toEqual([]);
    expect(
      (await fixture.handlers.memoryList({ scope: "user" })).notes,
    ).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("daily memory is opt-in, persisted, disableable and wakes its timer", async () => {
  const fixture = await setup();
  try {
    expect(nextMemoryMaintenance(fixture.core)).toBeUndefined();
    const enabled = await fixture.handlers.memoryDaily({
      scope: "project",
      enabled: true,
    });
    expect(enabled.daily).toBe(true);
    expect(enabled.next! > Date.now()).toBe(true);
    expect(fixture.resumed()).toBe(1);
    await fixture.handlers.memoryDaily({ scope: "project", enabled: true });
    expect(nextMemoryMaintenance(fixture.core)).toBe(enabled.next!);
    await fixture.handlers.memoryDaily({ scope: "project", enabled: false });
    expect(nextMemoryMaintenance(fixture.core)).toBeUndefined();
  } finally {
    await fixture.close();
  }
});

test("daily memory is one switch for the user and every project with notes, kept across restarts", async () => {
  const fixture = await setup();
  try {
    const project = memoryStore(fixture.core);
    const projectWithNotes = join(fixture.f.directory, "with-notes");
    const projectWithoutNotes = join(fixture.f.directory, "without-notes");
    mkdirSync(join(projectWithNotes, ".codebun", "memory"), { recursive: true });
    mkdirSync(projectWithoutNotes, { recursive: true });
    const conversation = fixture.core.conversation;
    fixture.core.store.saveConversation({
      ...conversation,
      id: "other-projects",
      workspace: {
        ...conversation.workspace,
        folders: [projectWithNotes, projectWithoutNotes].map((path) => ({ ...conversation.workspace.folders[0]!, path })),
      },
    });
    const enabled = await fixture.handlers.memoryDaily({ scope: "project", enabled: true });
    expect(enabled.daily).toBe(true);
    expect((await fixture.handlers.memoryList({ scope: "user" })).daily).toBe(true);
    const reopened = new Store(fixture.core.store.path);
    try {
      const directories = (JSON.parse(reopened.preference("memory:dailyJobs")!) as { directory: string }[]).map((job) => job.directory);
      expect(directories).toContain(project.directory);
      expect(directories).toContain(memoryStore(fixture.core, "user").directory);
      expect(directories).toContain(join(projectWithNotes, ".codebun", "memory"));
      expect(directories).not.toContain(join(projectWithoutNotes, ".codebun", "memory"));
    } finally {
      reopened.close();
    }
    fixture.core.store.setPreference(
      "memory:dailyJobs",
      JSON.stringify([{ directory: memoryStore(fixture.core, "user").directory, next: Date.now() + 1 }]),
    );
    expect((await fixture.handlers.memoryList({ scope: "project" })).daily).toBe(true);
    const disabled = await fixture.handlers.memoryDaily({ scope: "user", enabled: false });
    expect(disabled.daily).toBe(false);
    expect((await fixture.handlers.memoryList({ scope: "project" })).daily).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("host claims memory consolidation once across callers, validates the fake agent and supports undo", async () => {
  const fixture = await setup();
  try {
    const memory = memoryStore(fixture.core);
    const firstEntry = memory.remember("Bun", "", "first");
    const secondEntry = memory.remember("Bun too", "", "second");
    await fixture.handlers.memoryDaily({ scope: "project", enabled: true });
    fixture.core.store.setPreference(
      "memory:dailyJobs",
      JSON.stringify([{ directory: memory.directory, next: Date.now() - 1 }]),
    );
    fixture.adapters.codex.hold = true;
    const abort = new AbortController();
    const first = maintainMemory(fixture.core, abort.signal);
    await until(() => !!fixture.adapters.codex.sessions[0]?.wait);
    await maintainMemory(fixture.core, abort.signal);
    expect(fixture.adapters.codex.sessions).toHaveLength(1);
    fixture.adapters.codex.sessions[0]!.wait!.resolve({
      status: "completed",
      text: JSON.stringify({
        merge: [
          {
            ids: [firstEntry.id, secondEntry.id],
            summary: "Bun",
            body: "Use bun",
          },
        ],
        forget: [],
      }),
    });
    await first;
    expect(
      (await fixture.handlers.memoryList({ scope: "project" })).canUndo,
    ).toBe(true);
    expect(memory.list()).toHaveLength(1);
    await fixture.handlers.memoryUndo({ scope: "project" });
    expect(memory.list()).toHaveLength(2);
  } finally {
    await fixture.close();
  }
});

test("disabling a memory routine invalidates a pending proposal", async () => {
  const fixture = await setup();
  try {
    const memory = memoryStore(fixture.core);
    const firstEntry = memory.remember("Bun", "", "first");
    const secondEntry = memory.remember("Bun too", "", "second");
    const before = memory.list();
    await fixture.handlers.memoryDaily({ scope: "project", enabled: true });
    fixture.core.store.setPreference(
      "memory:dailyJobs",
      JSON.stringify([{ directory: memory.directory, next: Date.now() - 1 }]),
    );
    fixture.adapters.codex.hold = true;
    const outcome = maintainMemory(
      fixture.core,
      new AbortController().signal,
    ).catch((error) => error);
    await until(() => !!fixture.adapters.codex.sessions[0]?.wait);
    await fixture.handlers.memoryDaily({ scope: "project", enabled: false });
    fixture.adapters.codex.sessions[0]!.wait!.resolve({
      status: "completed",
      text: JSON.stringify({
        merge: [
          {
            ids: [firstEntry.id, secondEntry.id],
            summary: "Bun",
            body: "Use bun",
          },
        ],
        forget: [],
      }),
    });
    expect(await outcome).toBeInstanceOf(Error);
    expect(memory.list()).toEqual(before);
    expect(memory.canUndo()).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("the removed Tasks plugin's preferences are dropped and its daily memory jobs kept", async () => {
  const fixture = await setup();
  try {
    const store = fixture.core.store;
    const jobs = JSON.stringify([{ directory: "/tmp/memory", next: 1 }]);
    store.setPreference("feature:schedule", "1");
    store.setPreference("feature:schedule:board", "{}");
    store.setPreference("feature:schedule:memoryJobs", jobs);
    store.setPreference("feature:git", "1");
    dropTasksLeftovers(store);
    dropTasksLeftovers(store);
    expect(store.preference("feature:schedule")).toBeUndefined();
    expect(store.preference("feature:schedule:board")).toBeUndefined();
    expect(store.preference("feature:schedule:memoryJobs")).toBeUndefined();
    expect(store.preference("memory:dailyJobs")).toBe(jobs);
    expect(store.preference("feature:git")).toBe("1");
  } finally {
    await fixture.close();
  }
});
