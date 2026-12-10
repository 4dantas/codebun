import { expect, test } from "bun:test";
import { join } from "node:path";
import { Host } from "../src/host/host";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Store } from "../../src/adapters/storage/store";
import { modelsKey } from "../../src/application/models";
import { deferred } from "../../src/adapters/engines/rpc";
import type { Events } from "../src/contracts/protocol";

async function setup() {
  const harness = await fixture();
  const native = fakeAdapters();
  const statePath = join(harness.directory, "state/db");
  const store = new Store(statePath);
  store.setPreference("engine-connected:claude", "1");
  store.setPreference("engine", "claude");
  store.setPreference(
    modelsKey("claude"),
    JSON.stringify([
      {
        id: "claude-opus-5-5",
        name: "Opus",
        efforts: ["high"],
        isDefault: true,
      },
      { id: "claude-haiku-5-5", name: "Haiku", efforts: ["low", "high"] },
    ]),
  );
  store.close();
  const events: { name: keyof Events; payload: any }[] = [];
  const host = new Host({
    version: "test",
    statePath,
    native,
    workspace: harness.repo,
    invocation: { command: "true", args: [] },
    emit: (name, payload) => {
      events.push({ name, payload });
    },
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window() {},
    openExternal() {},
    newWindow() {},
    zoom() {},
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
  await host.handlers.ready(undefined);
  return {
    host,
    native,
    events,
    done: async () => {
      await host.shutdown();
      await harness.cleanup();
    },
  };
}

test("/btw bypasses the principal and queue, streams in its own panel, and keeps the draft", async () => {
  const testHost = await setup();
  try {
    testHost.native.claude.hold = true;
    const main = testHost.host.core.submitMessage("MAIN_TASK");
    await until(() => !!testHost.native.claude.sessions.at(-1)?.wait);
    const principal = testHost.native.claude.sessions.at(-1)!;
    await testHost.host.handlers.submit({ text: "/btw What does this mean?" });
    await until(() => testHost.host.snapshot().sideConversation?.state === "thinking");
    const side = testHost.native.claude.sessions.at(-1)!;
    expect(side.options).toMatchObject({
      model: "claude-haiku-5-5",
      effort: "low",
      readOnly: true,
    });
    await testHost.host.handlers.saveDraft({
      text: "keep typing",
      attachments: [],
    });
    side.sink.emit({ type: "text", text: "Streamed answer" });
    await until(() =>
      testHost.events.some(
        (event) =>
          event.name === "snapshot" &&
          event.payload.sideConversation?.rows.some(
            (row: any) => row.text === "Streamed answer",
          ),
      ),
    );
    expect(testHost.host.core.main.session).toBe(principal.session);
    expect(principal.wait).toBeDefined();
    expect(principal.prompts).toHaveLength(1);
    expect(testHost.host.core.queuedMessages).toEqual([]);
    expect(testHost.host.snapshot().draft.text).toBe("keep typing");
    expect(
      testHost.host.core
        .messages()
        .some((row) => row.text.includes("What does this mean")),
    ).toBe(false);
    await testHost.host.handlers.closeSideConversation(undefined);
    expect(testHost.host.snapshot().sideConversation).toBeUndefined();
    expect(testHost.host.core.attendant).toBeUndefined();
    expect(principal.wait).toBeDefined();
    await testHost.host.core.stopMain();
    await main;
  } finally {
    await testHost.done();
  }
});

test("changing models retains the short side conversation and rejects unannounced models", async () => {
  const testHost = await setup();
  try {
    await testHost.host.handlers.askSideConversation({ question: "First question" });
    await until(() => testHost.host.snapshot().sideConversation?.state === "idle");
    const first = testHost.native.claude.sessions.at(-1)!;
    const id = testHost.host.snapshot().sideConversation!.id;
    await expect(
      testHost.host.handlers.setSideConversationModel({ model: "invented-model" }),
    ).rejects.toThrow();
    await testHost.host.handlers.setSideConversationModel({ model: "claude-opus-5-5" });
    expect(testHost.host.snapshot().sideConversation).toMatchObject({
      id,
      state: "idle",
      model: "claude-opus-5-5",
    });
    expect(testHost.host.snapshot().sideConversation!.rows.map((row) => row.text)).toEqual([
      "First question",
      "Reply claude",
    ]);
    await testHost.host.handlers.askSideConversation({ question: "Follow up" });
    await until(() => testHost.host.snapshot().sideConversation?.state === "idle");
    const second = testHost.native.claude.sessions.at(-1)!;
    expect(second).not.toBe(first);
    expect(second.options).toMatchObject({
      model: "claude-opus-5-5",
      readOnly: true,
    });
    expect(second.prompts.at(-1)).toContain("Earlier side conversation");
    expect(second.prompts.at(-1)).toContain("First question");
    expect(testHost.host.core.main.session).toBeUndefined();
    expect(testHost.host.core.messages()).toEqual([]);
  } finally {
    await testHost.done();
  }
});

test("fast-tier profiles select the principal engine's cheapest announced model without relying on a name substring", async () => {
  const testHost = await setup();
  try {
    testHost.host.core.store.setPreference("engine-connected:codex", "1");
    testHost.host.core.store.setPreference(
      modelsKey("codex"),
      JSON.stringify([
        {
          id: "gpt-6.1-sol",
          name: "Sol",
          efforts: ["low", "high"],
          isDefault: true,
        },
        { id: "gpt-6-luna", name: "Luna", efforts: ["low", "high"] },
      ]),
    );
    await testHost.host.core.switch("codex");
    await testHost.host.handlers.openSideConversation(undefined);
    expect(testHost.native.codex.sessions.at(-1)!.options).toMatchObject({
      model: "gpt-6-luna",
      effort: "low",
      readOnly: true,
    });
    expect(testHost.host.snapshot().sideConversation?.engine).toBe("codex");
  } finally {
    await testHost.done();
  }
});

test("closing while connecting closes the late native session without dispatching the question", async () => {
  const testHost = await setup();
  const gate = deferred<void>();
  let closed = false;
  const original = testHost.native.claude.open.bind(testHost.native.claude);
  testHost.native.claude.open = async (options, sink) => {
    await gate.promise;
    const session = await original(options, sink);
    const close = session.close.bind(session);
    session.close = async () => {
      closed = true;
      await close();
    };
    return session;
  };
  try {
    const opening = testHost.host.handlers.askSideConversation({ question: "Too late" });
    await until(() => !!testHost.host.core.attendant);
    await testHost.host.handlers.closeSideConversation(undefined);
    gate.resolve();
    await expect(opening).rejects.toThrow();
    await until(() => closed);
    expect(testHost.host.snapshot().sideConversation).toBeUndefined();
    expect(testHost.native.claude.sessions.at(-1)!.prompts).toEqual([]);
  } finally {
    gate.resolve();
    await testHost.done();
  }
});

test("a refused model change keeps the side history and a later question reconnects safely", async () => {
  const testHost = await setup();
  try {
    await testHost.host.handlers.askSideConversation({ question: "Keep this side history" });
    await until(() => testHost.host.snapshot().sideConversation?.state === "idle");
    testHost.native.claude.failOpen = true;
    await expect(
      testHost.host.handlers.setSideConversationModel({ model: "claude-opus-5-5" }),
    ).rejects.toThrow("Cannot connect");
    expect(testHost.host.snapshot().sideConversation?.rows.map((row) => row.text)).toEqual([
      "Keep this side history",
      "Reply claude",
    ]);
    expect(testHost.host.snapshot().sideConversation?.error).toBe("Cannot connect");
    testHost.native.claude.failOpen = false;
    await testHost.host.handlers.askSideConversation({ question: "Try this follow-up" });
    await until(() => testHost.host.snapshot().sideConversation?.state === "idle");
    expect(testHost.host.snapshot().sideConversation?.rows).toHaveLength(4);
    expect(testHost.native.claude.sessions.at(-1)!.prompts[0]).toContain(
      "Keep this side history",
    );
    expect(testHost.host.core.messages()).toEqual([]);
  } finally {
    await testHost.done();
  }
});

test("leaving the conversation closes its side session, and voice start reports the shared-slot conflict", async () => {
  const testHost = await setup();
  try {
    await testHost.host.handlers.openSideConversation(undefined);
    await expect(testHost.host.handlers.callStart(undefined)).rejects.toThrow();
    await testHost.host.handlers.sessionNew(undefined);
    expect(testHost.host.snapshot().sideConversation).toBeUndefined();
    expect(testHost.host.core.attendant).toBeUndefined();
  } finally {
    await testHost.done();
  }
});
