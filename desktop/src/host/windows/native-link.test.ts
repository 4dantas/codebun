import { expect, test } from "bun:test";
import { nativeLink, readLines } from "./native-link";

test("a null input reaches the handler as no input, so its defaults apply", async () => {
  const messages: unknown[] = [];
  const link = nativeLink(
    {
      agentUpdate: ({ engine }: { engine?: string } = {}) => engine ?? "all",
    } as Record<string, (input: unknown) => unknown>,
    (line) => messages.push(JSON.parse(line)),
    () => {},
  );
  await link.receive(
    JSON.stringify({ id: 1, command: "agentUpdate", input: null }),
  );
  expect(messages).toEqual([{ id: 1, result: "all" }]);
});

test("answers calls by id, reports failures, refuses unknown commands and sends document ones to the files service", async () => {
  const messages: unknown[] = [];
  const reportedOperations: string[] = [];
  const link = nativeLink(
    {
      ready: () => ({ snapshot: { revision: 1 } }),
      submit: async () => undefined,
      stopSessionWork: () => {
        throw new Error("nothing to stop");
      },
      fileRead: () => "must not run",
      plugin: (input) => ({ via: "plugin", input }),
    },
    (line) => {
      expect(line.endsWith("\n")).toBe(true);
      messages.push(JSON.parse(line));
    },
    (operation) => reportedOperations.push(operation),
  );
  await link.receive(JSON.stringify({ id: 1, command: "ready" }));
  await link.receive(
    JSON.stringify({
      id: 2,
      command: "submit",
      input: { text: "oi\nduas linhas" },
    }),
  );
  await link.receive(JSON.stringify({ id: 3, command: "stopSessionWork" }));
  await link.receive(JSON.stringify({ id: 4, command: "nope" }));
  await link.receive(
    JSON.stringify({ id: 5, command: "fileRead", input: { path: "/a" } }),
  );
  await link.receive(JSON.stringify({ id: 6, command: "toString" }));
  await link.receive("not json");
  await link.receive("null");
  await link.receive(JSON.stringify({ command: "ready" }));
  link.emit("snapshot", { revision: 2 });
  expect(messages).toEqual([
    { id: 1, result: { snapshot: { revision: 1 } } },
    { id: 2, result: null },
    { id: 3, error: "nothing to stop" },
    { id: 4, error: "Unknown command: nope" },
    {
      id: 5,
      result: {
        via: "plugin",
        input: { id: "files", name: "fileRead", input: { path: "/a" } },
      },
    },
    { id: 6, error: "Unknown command: toString" },
    { event: "snapshot", payload: { revision: 2 } },
  ]);
  expect(reportedOperations).toEqual([
    "stopSessionWork",
    "native link: unreadable line",
    "native link: call without id",
    "native link: call without id",
  ]);
});

test("splits a byte stream into lines across chunk boundaries", async () => {
  const bytes = new TextEncoder().encode(
    '{"id":1}\n{"id":2,"command":"é"}\n{"id":3}',
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const [start, end] of [
        [0, 5],
        [5, 29],
        [29, 30],
        [30, bytes.length],
      ])
        controller.enqueue(bytes.slice(start, end));
      controller.close();
    },
  });
  const lines: string[] = [];
  await readLines(stream, (line) => lines.push(line));
  expect(lines).toEqual(['{"id":1}', '{"id":2,"command":"é"}', '{"id":3}']);
});
