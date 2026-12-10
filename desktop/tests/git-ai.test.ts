import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { fixture, fakeAdapters, run, until } from "../../tests/helpers";
import { Store } from "../../src/adapters/storage/store";
import { Host } from "../src/host/host";
import gitManifest from "../src/features/git/manifest";
import gitService from "../src/features/git/host";
import type { AiSession } from "../src/features/git/shared";

for (const mode of ["auto", "plan"] as const) {
  test(`Git AI dispatch preserves ${mode} configuration, selected root and reopens the same native coordinator`, async () => {
    const harness = await fixture();
    const other = await fixture();
    const native = fakeAdapters();
    native.claude.hold = true;
    const open = native.claude.open.bind(native.claude);
    native.claude.open = async (options, sink) => {
      const session = await open(options, sink);
      session.capabilities.modelOptions = [
        { id: "fixture", name: "Fixture", efforts: ["high"], isDefault: true },
      ];
      return session;
    };
    const statePath = join(harness.directory, "state/db");
    const store = new Store(statePath);
    store.setPreference("engine-connected:claude", "1");
    store.setPreference("engine", "claude");
    store.close();
    const workspace = join(harness.directory, "fixture.code-workspace");
    await writeFile(
      workspace,
      JSON.stringify({
        folders: [
          { path: other.repo, name: "Other root" },
          { path: harness.repo, name: "Git fixture" },
        ],
      }),
    );
    await writeFile(join(harness.repo, "main.txt"), "changed by fixture\n");
    const host = new Host({
      version: "test",
      statePath,
      native,
      workspace,
      emit: () => {},
      invocation: { command: "true", args: [] },
      pickFolder: async () => undefined,
      pickFiles: async () => [],
      window: () => {},
      openExternal: () => {},
      newWindow: () => {},
      zoom: () => {},
      rtk: { executable: null, home: join(harness.directory, "home") },
      plugins: [
        {
          manifest: gitManifest,
          service: async () => ({ default: gitService }),
        },
      ],
    });
    try {
      await host.start();
      await host.handlers.ready(undefined);
      const selectedRoot = host.core.conversation.workspace.folders.find(
        (folder) => folder.path === harness.repo,
      )!.id;
      await host.handlers.rootSelect({ id: selectedRoot });
      await until(
        () =>
          host.core.conversation.workspace.activeRootId === selectedRoot &&
          !host.core.switching,
      );
      await host.handlers.configure({
        engine: "claude",
        mode,
        model: "fixture",
        effort: "high",
      });
      await until(
        () =>
          !host.core.switching &&
          host.core.conversation.mode === mode &&
          host.core.conversation.model === "fixture" &&
          host.core.conversation.effort === "high",
      );
      const origin = host.core.conversation.id;
      const rootId = host.core.conversation.workspace.activeRootId;
      const head = await run(["git", "rev-parse", "HEAD"], harness.repo);
      const prepared = (await host.handlers.plugin({
        id: "git",
        name: "manage",
        input: { action: "prepare", root: harness.repo, rootId },
      })) as AiSession;
      expect(host.core.conversation.id).toBe(origin);
      await until(() =>
        native.claude.sessions.some((session) =>
          session.prompts.some(
            (prompt) =>
              prompt.includes("Source control") ||
              prompt.includes("Controle de versão"),
          ),
        ),
      );
      const session = native.claude.sessions.find((nativeSession) =>
        nativeSession.prompts.some((prompt) => prompt.includes(harness.repo)),
      )!;
      expect(session.options.model).toBe("fixture");
      expect(session.options.effort).toBe("high");
      expect(session.options.mode).toBe(mode);
      expect(session.options.cwd).toBe(harness.repo);
      expect(session.options.roots).toEqual([other.repo, harness.repo]);
      const listed = await host.handlers.sessions(undefined);
      expect(
        listed.find((session) => session.id === prepared.id),
      ).toMatchObject({
        running: true,
      });
      const saved = host.core.store.conversation(prepared.id)!;
      expect(saved.title).toContain(" · ");
      const userMessages = host.core.store
        .messages(prepared.id)
        .filter((row) => row.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]!.text).not.toContain('"repository":');
      const question = session.sink.ask({
        id: "git-question",
        title: "Resolve ambiguity",
        detail: "",
        questions: [{ question: "Keep which intent?", options: ["A", "B"] }],
      });
      expect(
        (await host.handlers.sessions(undefined)).find(
          (session) => session.id === prepared.id,
        )?.waiting,
      ).toBe(true);
      const opened = native.claude.sessions.length;
      await host.handlers.sessionOpen({ id: prepared.id });
      expect(host.core.conversation.id).toBe(prepared.id);
      expect(host.core.conversation.workspace.activeRootId).toBe(rootId);
      expect(host.core.conversation.workspace.source).toBe(workspace);
      expect(native.claude.sessions).toHaveLength(opened);
      expect(host.core.permissions).toHaveLength(1);
      host.handlers.answerPermission({
        id: host.core.permissions[0]!.id,
        answer: { allow: false },
      });
      expect((await question).allow).toBe(false);
      expect(await run(["git", "rev-parse", "HEAD"], harness.repo)).toBe(head);
      expect(
        await run(["git", "diff", "--cached", "--name-only"], harness.repo),
      ).toBe("");
    } finally {
      await host.shutdown();
      await harness.cleanup();
      await other.cleanup();
    }
  });
}
