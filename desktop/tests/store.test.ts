import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { setCoreLocale } from "../../src/i18n/core";
import type { Bridge } from "../src/remote-page/host/bridge";
import type { Snapshot } from "../src/contracts/protocol";

const path = join(import.meta.dir, "../src/remote-page/host/bridge.ts");
const real = await import(path);
const wire: { emit(name: string, payload: unknown): void; on: Bridge["on"] } =
  real.events();
const whole = {
  revision: 1,
  version: "test",
  locale: "pt",
  notice: "Pronto",
  queuePaused: false,
  model: { id: "fixture", name: "Fixture", efforts: [] },
  tasks: [{ id: "t1" }],
  plugins: [{ id: "codex" }],
  terminals: [{ id: "shell", title: "sh", kind: "shell" }],
} as unknown as Snapshot;
mock.module(path, () => ({
  ...real,
  connect: async (): Promise<Bridge> => ({
    call: (async (name: string) => {
      if (name !== "ready") return undefined;
      wire.emit("snapshot", { notice: "stale", revision: 0 });
      return {
        snapshot: structuredClone(whole),
        transcript: { conversationId: "c", reset: true, rows: [] },
      };
    }) as Bridge["call"],
    on: wire.on,
  }),
}));
const store = await import("../src/remote-page/host/store");
const push = (delta: unknown) =>
  wire.emit("snapshot", JSON.parse(JSON.stringify(delta)));

const page = globalThis as { document?: unknown };
const hadDocument = "document" in page;
beforeAll(async () => {
  if (!hadDocument) page.document = { documentElement: {} };
  await store.boot();
});
afterAll(() => {
  if (!hadDocument) delete page.document;
  setCoreLocale("pt");
});

test("a delta replaces the keys it carries; the others keep their identity and null removes a key", () => {
  const before = store.currentSnapshot();
  expect(before).toEqual(whole);
  push({ notice: "Trabalhando", revision: 2 });
  const after = store.currentSnapshot();
  expect(after).not.toBe(before);
  expect(after.notice).toBe("Trabalhando");
  expect(after.revision).toBe(2);
  expect(after.tasks).toBe(before.tasks);
  expect(after.plugins).toBe(before.plugins);
  expect(after.model).toBe(before.model);

  push({ model: null, revision: 3 });
  expect("model" in store.currentSnapshot()).toBe(false);
  expect(store.currentSnapshot().model).toBeUndefined();
  expect(store.currentSnapshot().tasks).toBe(before.tasks);
});

test("tasks are resent whole; the ones that did not change keep their object", () => {
  const before = store.currentSnapshot().tasks;
  push({ tasks: [{ id: "t1" }, { id: "t2", state: "running" }], revision: 7 });
  const after = store.currentSnapshot().tasks;
  expect(after).not.toBe(before);
  expect(after[0]).toBe(before[0]);
  push({
    tasks: [
      { id: "t1", state: "completed" },
      { id: "t2", state: "running" },
    ],
    revision: 8,
  });
  const last = store.currentSnapshot().tasks;
  expect(last[0]).not.toBe(after[0]);
  expect(last[0]).toMatchObject({ id: "t1", state: "completed" });
  expect(last[1]).toBe(after[1]);
});

test("a transcript delta patches the sorted rows: in place, appended, trimmed, or reset", () => {
  const message = (id: number, text = "") =>
    ({ id, text }) as unknown as import("../src/contracts/protocol").Message;
  const delta = (rows: ReturnType<typeof message>[], extra: object = {}) => ({
    conversationId: "c",
    reset: false,
    rows,
    ...extra,
  });
  const held = [message(1), message(3), message(5)];
  const streamed = store.mergeTranscript(held, delta([message(3, "token")]));
  expect(streamed.map((row) => row.text)).toEqual(["", "token", ""]);
  expect(streamed[0]).toBe(held[0]!);
  expect(held[1]!.text).toBe("");
  const grown = store.mergeTranscript(
    streamed,
    delta([message(4), message(6)], { firstVisibleMessageId: 3 }),
  );
  expect(grown.map((row) => row.id)).toEqual([3, 4, 5, 6]);
  expect(
    store
      .mergeTranscript(grown, delta([message(9)], { reset: true }))
      .map((row) => row.id),
  ).toEqual([9]);
});

test("a transcript delta with unchanged text keeps the rows array", () => {
  const held = [
    { id: 1, text: "" },
  ] as unknown as import("../src/contracts/protocol").Message[];
  expect(
    store.mergeTranscript(held, {
      conversationId: "c",
      reset: false,
      rows: [],
      firstVisibleMessageId: 1,
    }),
  ).toBe(held);
  expect(
    store.mergeTranscript(held, {
      conversationId: "c",
      reset: false,
      rows: [{ ...held[0]! }],
      firstVisibleMessageId: 1,
    }),
  ).toBe(held);
});
