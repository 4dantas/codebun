import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { groupComparisons } from "../../src/application/best-of-n";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host } from "../src/host/host";

test("The comparison command and slash command run connected models and apply only the selected patch", async () => {
  const harness = await fixture();
  const native = fakeAdapters();
  native.codex.hold = true;
  native.claude.hold = true;
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: harness.repo,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  try {
    await host.start();
    host.handlers.pluginConnect({ id: "codex" });
    host.handlers.pluginConnect({ id: "claude" });

    await expect(
      host.handlers.taskCompare({
        prompt: "Apenas um",
        choices: [{ engine: "codex" }],
      }),
    ).rejects.toThrow();
    await expect(
      host.handlers.taskCompare({
        prompt: "Agente desconectado",
        choices: [{ engine: "codex" }, { engine: "antigravity" }],
      }),
    ).rejects.toThrow();

    const started = await host.handlers.taskCompare({
      prompt: "Implementar validação de cupom",
      choices: [
        { engine: "codex", model: "gpt-5.5-codex" },
        { engine: "claude", model: "claude-opus-5-5" },
      ],
    });
    expect(started.taskIds).toHaveLength(2);

    await until(
      () =>
        !!native.codex.sessions[0]?.wait && !!native.claude.sessions[0]?.wait,
    );

    await writeFile(
      join(native.codex.sessions[0]!.options.cwd, "main.txt"),
      "codex-version\nsecond\nthird\n",
    );
    native.codex.sessions[0]!.sink.emit({
      type: "usage",
      usage: { inputTokens: 900, outputTokens: 100, costUsd: 0.04 },
    });
    native.codex.sessions[0]!.wait!.resolve({
      text: "Pronto.\n`bun test` → 5 pass, 0 fail",
      status: "completed",
    });

    await writeFile(
      join(native.claude.sessions[0]!.options.cwd, "main.txt"),
      "claude-version\nsecond\nthird\n",
    );
    native.claude.sessions[0]!.sink.emit({
      type: "usage",
      usage: { inputTokens: 1100, outputTokens: 300, costUsd: 0.09 },
    });
    native.claude.sessions[0]!.wait!.resolve({
      text: "Pronto.\n`bun test` → 6 pass, 0 fail",
      status: "completed",
    });

    await until(() =>
      started.taskIds.every((id) => {
        const task = host.core.tasks.find((task) => task.id === id);
        return task?.state === "completed" && !!task.changeSet?.resultCommit;
      }),
    );

    const snap = host.snapshot();
    for (const id of started.taskIds) {
      const task = snap.tasks.find((task) => task.id === id)!;
      expect(task.changeSet?.patch).toBeUndefined();
      expect(task.changeSet?.filesChanged).toBe(1);
      expect(task.changeSet?.linesAdded).toBe(1);
      expect(task.changeSet?.linesRemoved).toBe(1);
    }

    const groups = groupComparisons(snap.tasks, snap.usage);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.group).toBe(started.group);
    expect(groups[0]!.participants.map((p) => p.tokens)).toEqual([1000, 1400]);

    const finished = host.core.tasks.find(
      (task) => task.id === started.taskIds[0],
    )!;
    const original = finished.changeSet!;
    const { filesChanged, linesAdded, linesRemoved, ...legacyChange } =
      original;
    finished.changeSet = legacyChange;
    try {
      const summary = () =>
        host.snapshot().tasks.find((task) => task.id === finished.id)
          ?.changeSet;
      expect(summary()).toMatchObject({
        filesChanged,
        linesAdded,
        linesRemoved,
      });
      expect(summary()?.patch).toBeUndefined();
      expect(finished.changeSet.patch).toBe(original.patch);
      legacyChange.patch +=
        "\ndiff --git a/extra.txt b/extra.txt\n@@ -0,0 +1 @@\n+one more line\n";
      expect(summary()?.linesAdded).toBe(linesAdded! + 1);
    } finally {
      finished.changeSet = original;
    }

    const winnerId = started.taskIds[0]!;
    const loserId = started.taskIds[1]!;
    await until(() => !!native.claude.sessions[1]?.wait);
    await expect(host.handlers.chooseComparisonTask({ id: winnerId })).rejects.toThrow();
    native.claude.sessions[1]!.wait!.resolve({ text: '{"findings":[]}', status: "completed" });
    await until(() => host.core.latestReview(winnerId)?.state === "completed");
    const chosen = await host.handlers.chooseComparisonTask({ id: winnerId });
    expect(chosen.status).toBe("applied");
    expect(await readFile(join(harness.repo, "main.txt"), "utf8")).toBe(
      "codex-version\nsecond\nthird\n",
    );

    const after = host.snapshot();
    expect(
      after.tasks.find((task) => task.id === winnerId)?.changeSet?.status,
    ).toBe("applied");
    expect(
      after.tasks.find((task) => task.id === loserId)?.changeSet?.status,
    ).toBe("discarded");
  } finally {
    await host.shutdown();
    await harness.cleanup();
  }
});
