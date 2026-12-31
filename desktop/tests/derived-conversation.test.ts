import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import { fakeAdapters, fixture } from "../../tests/helpers";
import { Host } from "../src/host/host";
import { createDerivedConversation } from "../src/host/sessions/derived-conversation";

async function setup() {
  const harness = await fixture();
  const native = fakeAdapters();
  const statePath = join(harness.directory, "state/db");
  const host = new Host({
    version: "test",
    statePath,
    native,
    workspace: harness.repo,
    invocation: { command: "true", args: [] },
    emit: () => {},
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: () => {},
    plugins: [],
    rtk: { executable: null, home: join(harness.directory, "home") },
    voice: {
      voiceSupported: () => false,
      voiceInstalled: () => false,
      voiceDownloadSize: () => 0,
      otherRecognition: () => false,
    },
  });
  await host.start();
  return {
    host,
    native,
    statePath,
    done: async () => {
      await host.shutdown();
      await harness.cleanup();
    },
  };
}

for (const locale of ["pt", "en"] as const)
  test(`derivation preserves source configuration and unsent draft, with complete bounded history (${locale})`, async () => {
    const { host, native, statePath, done } = await setup();
    try {
      await host.handlers.setLocale({ locale });
      const source = host.core.conversation;
      source.title = "Original";
      source.engine = "claude";
      source.mode = "plan";
      source.model = "fixture-model";
      source.effort = "high";
      source.ultracode = true;
      source.availability = { agents: ["claude"] };
      source.goal = {
        objective: "source-only goal",
        status: "active",
        turns: 1,
      };
      const store = host.core.store;
      store.saveConversation(source);
      const principal = `principal:${source.id}`;
      const ids = store.writeSessionChanges(() =>
        Array.from({ length: 430 }, (_, index) =>
          store.addMessage(source.id, principal, { role: index % 2 ? "assistant" : "user", content: `visible-${index}` }),
        ),
      );
      const cutoff = ids[420]!;
      store.addMessage(source.id, principal, { role: "reasoning", content: "private reasoning" });
      store.saveNative(
        source.id,
        principal,
        { engine: "claude", nativeId: "source-native", cwd: source.workspace.folders[0]!.path },
      );
      store.setPreference(
        `queue:${source.id}`,
        JSON.stringify([{ id: "queue", text: "source queue" }]),
      );
      store.setPreference(`plan:${source.id}`, "source-only plan");
      const draft = {
        text: "still typing",
        attachments: [
          {
            id: "draft",
            kind: "text" as const,
            name: "Draft context",
            text: "private unsent draft",
          },
        ],
      };
      const sourceBefore = structuredClone(store.transcript(source.id, -1));
      const opened = Object.values(native).reduce(
        (count, adapter) => count + adapter.sessions.length,
        0,
      );
      const { id } = await host.handlers.sessionDerive({
        conversationId: source.id,
        messageId: cutoff,
        draft,
      });
      expect(id).not.toBe(source.id);
      expect(host.core.conversation).toMatchObject({
        engine: "claude",
        mode: "plan",
        model: "fixture-model",
        effort: "high",
        ultracode: true,
        availability: source.availability,
        workspace: source.workspace,
        generation: 0,
      });
      expect(host.core.requestedModel()).toBe("fixture-model");
      expect(host.core.conversation.goal).toBeUndefined();
      expect(host.core.main.session).toBeUndefined();
      expect(host.core.permissions).toEqual([]);
      expect(host.core.tasks).toEqual([]);
      expect(host.core.queuedMessages).toEqual([]);
      expect(host.core.plan).toBe("");
      expect(
        Object.values(native).reduce(
          (count, adapter) => count + adapter.sessions.length,
          0,
        ),
      ).toBe(opened);
      const destination = (await host.handlers.ready(undefined)).snapshot.draft;
      expect(destination.text).toBe("");
      expect(destination.attachments).toHaveLength(1);
      const context = destination.attachments[0]!;
      expect(context.kind).toBe("text");
      if (context.kind !== "text") throw new Error("Expected text context");
      const history = JSON.parse(
        context.text.slice(context.text.indexOf("\n\n") + 2),
      ) as { id: number; text: string }[];
      expect(history).toHaveLength(421);
      expect(history[0]?.text).toBe("visible-0");
      expect(history.at(-1)).toMatchObject({ id: cutoff, text: "visible-420" });
      expect(context.text).not.toContain("private unsent draft");
      expect(context.text).not.toContain("visible-421");
      expect(context.text).not.toContain("private reasoning");
      const disk = new Store(statePath);
      try {
        expect(disk.preference(`draft:${source.id}`)).toBe(draft.text);
        expect(
          JSON.parse(disk.preference(`attachments:${source.id}`)!),
        ).toEqual(draft.attachments);
        expect(disk.transcript(source.id, -1)).toEqual(sourceBefore);
        expect(disk.transcript(id, -1)).toEqual([]);
        expect(disk.native(id, `principal:${id}`, "claude")).toBeNull();
        expect(disk.preference(`queue:${source.id}`)).toContain("source queue");
        disk.updateMessage(cutoff, "changed later");
        expect(disk.preference(`attachments:${id}`)).not.toContain(
          "changed later",
        );
      } finally {
        disk.close();
      }
      await host.handlers.sessionOpen({ id: source.id });
      expect((await host.handlers.ready(undefined)).snapshot.draft).toEqual(
        draft,
      );
    } finally {
      await done();
    }
  });

test("invalid boundaries and stale concurrent navigation never create a conversation or overwrite another draft", async () => {
  const { host, done } = await setup();
  try {
    const source = host.core.conversation;
    const messageId = host.core.store.addMessage(
      source.id,
      `principal:${source.id}`,
      { role: "user", content: "selected" },
    );
    await host.handlers.saveDraft({ text: "keep source", attachments: [] });
    const before = host.core.store.conversations(source.workspace.id).length;
    for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER]) {
      expect(() =>
        createDerivedConversation(
          host.core.store,
          source,
          {
            conversationId: source.id,
            messageId: id,
            draft: { text: "bad", attachments: [] },
          },
          { locale: "en" },
        ),
      ).toThrow();
    }
    expect(host.core.store.conversations(source.workspace.id)).toHaveLength(
      before,
    );
    expect(host.core.store.preference(`draft:${source.id}`)).toBe(
      "keep source",
    );
    const navigation = host.handlers.sessionNew(undefined);
    const stale = host.handlers.sessionDerive({
      conversationId: source.id,
      messageId,
      draft: { text: "wrong target", attachments: [] },
    });
    await navigation;
    await expect(stale).rejects.toThrow();
    expect(host.core.conversation.id).not.toBe(source.id);
    expect((await host.handlers.ready(undefined)).snapshot.draft.text).toBe("");
    expect(host.core.store.conversations(source.workspace.id)).toHaveLength(
      before + 1,
    );
    const foreignId = host.core.store.addMessage(
      host.core.conversation.id,
      host.core.main.id,
      { role: "user", content: "foreign" },
    );
    expect(() =>
      createDerivedConversation(
        host.core.store,
        source,
        { conversationId: source.id, messageId: foreignId },
        { locale: "en" },
      ),
    ).toThrow();
  } finally {
    await done();
  }
});

test("authored delegate reports remain in derived context through the exact cutoff, without tool activity or reasoning", async () => {
  const { host, done } = await setup();
  try {
    const source = host.core.conversation;
    const store = host.core.store;
    const actor = host.core.main.id;
    const sender = {
      id: "delegate",
      name: "Rafael",
      engine: "claude" as const,
      model: "fixture",
    };
    store.addMessage(source.id, actor, { role: "user", content: "Original question" });
    store.addMessage(source.id, actor, { role: "activity", content: "Tool activity excluded" });
    store.addMessage(source.id, actor, { role: "reasoning", content: "Reasoning excluded" });
    store.addMessage(
      source.id,
      actor,
      { role: "tool", content: "Unauthored tool output excluded" },
    );
    store.addMessage(
      source.id,
      actor,
      { role: "system", content: "Visible authored message", engine: "claude", sender },
    );
    store.addMessage(
      source.id,
      "call:attendant",
      { role: "assistant", content: "Call history excluded", engine: "claude", sender },
    );
    const cutoff = store.addMessage(
      source.id,
      actor,
      { role: "tool", content: "Delegate decision included", engine: "claude", sender },
    );
    store.addMessage(
      source.id,
      actor,
      { role: "tool", content: "Report after cutoff excluded", engine: "claude", sender },
    );
    const created = createDerivedConversation(
      store,
      source,
      { conversationId: source.id, messageId: cutoff },
      { locale: "en" },
    );
    const [context] = JSON.parse(
      store.preference(`attachments:${created.id}`)!,
    ) as { text: string }[];
    const copied = JSON.parse(
      context!.text.slice(context!.text.indexOf("\n\n") + 2),
    );
    expect(copied.map((row: { text: string }) => row.text)).toEqual([
      "Original question",
      "Visible authored message",
      "Delegate decision included",
    ]);
    expect(copied.at(-1)).toMatchObject({ id: cutoff, role: "tool", sender });
  } finally {
    await done();
  }
});

test("duplicate keeps the whole history and the folder, starts a new native session and leaves the original alone", async () => {
  const { host, native, statePath, done } = await setup();
  try {
    await host.handlers.setLocale({ locale: "en" });
    const source = host.core.conversation;
    source.title = "Original";
    source.model = "fixture";
    const store = host.core.store;
    store.saveConversation(source);
    store.setPreference(`automatic-model:${source.id}`, "fixture");
    const principal = `principal:${source.id}`;
    for (let i = 0; i < 5; i++)
      store.addMessage(
        source.id,
        principal,
        { role: i % 2 ? "assistant" : "user", content: `m${i}` },
      );
    store.addMessage(source.id, principal, { role: "reasoning", content: "private reasoning" });
    store.saveNative(
      source.id,
      principal,
      { engine: "claude", nativeId: "source-native", cwd: source.workspace.folders[0]!.path },
    );
    const { id: folder } = await host.handlers.sessionFolderCreate({
      name: "Tries",
    });
    await host.handlers.sessionMove({ id: source.id, folder });
    const opened = Object.values(native).reduce(
      (count, adapter) => count + adapter.sessions.length,
      0,
    );
    const { id } = await host.handlers.sessionDuplicate({ id: source.id });
    expect(id).not.toBe(source.id);
    expect(host.core.conversation.title).toBe("Original (copy)");
    expect(host.core.conversation.model).toBe("fixture");
    expect(host.core.requestedModel()).toBeUndefined();
    expect(
      Object.values(native).reduce(
        (count, adapter) => count + adapter.sessions.length,
        0,
      ),
    ).toBe(opened);
    const context = (await host.handlers.ready(undefined)).snapshot.draft
      .attachments[0]!;
    if (context.kind !== "text") throw new Error("Expected text context");
    const history = JSON.parse(
      context.text.slice(context.text.indexOf("\n\n") + 2),
    ) as { text: string }[];
    expect(history.map((row) => row.text)).toEqual([
      "m0",
      "m1",
      "m2",
      "m3",
      "m4",
    ]);
    const disk = new Store(statePath);
    try {
      expect(disk.native(id, `principal:${id}`, "claude")).toBeNull();
      expect(disk.native(source.id, principal, "claude")?.id).toBe(
        "source-native",
      );
      expect(disk.transcript(source.id, -1)).toHaveLength(6);
      expect(disk.folderOf(source.workspace.id).get(id)).toBe(folder);
    } finally {
      disk.close();
    }
    await host.handlers.sessionFolderDelete({ id: folder });
    await host.handlers.sessionRename({ id: source.id, title: "  Renamed " });
    const list = await host.handlers.sessions(undefined);
    expect(list.map((session) => [session.title, session.folder])).toEqual(
      expect.arrayContaining([
        ["Renamed", undefined],
        ["Original (copy)", undefined],
      ]),
    );
    expect(() =>
      host.handlers.sessionRename({ id: source.id, title: "  " }),
    ).toThrow();
    expect(() =>
      host.handlers.sessionMove({ id: source.id, folder: "nope" }),
    ).toThrow();
  } finally {
    await done();
  }
});
