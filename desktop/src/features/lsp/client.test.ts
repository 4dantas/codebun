import { expect, test } from "bun:test";
import { Rpc } from "./client";

const encoder = new TextEncoder();
const frame = (message: object) => {
  const body = JSON.stringify(message);
  return `Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`;
};
const bodies = (written: string[]) => written.map((text) => JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)));

test("requests are framed with the byte length, and answered even when the answer arrives in pieces", async () => {
  const written: string[] = [];
  const rpc = new Rpc((text) => written.push(text), 1000);
  const answer = rpc.request("initialize", { name: "café" });
  expect(written[0]!.startsWith("Content-Length: ")).toBe(true);
  expect(bodies(written)[0]).toEqual({ jsonrpc: "2.0", id: 1, method: "initialize", params: { name: "café" } });
  const reply = encoder.encode(frame({ jsonrpc: "2.0", id: 1, result: { ok: "sim" } }));
  rpc.feed(reply.subarray(0, 10));
  rpc.feed(reply.subarray(10, 30));
  rpc.feed(reply.subarray(30));
  expect(await answer).toEqual({ ok: "sim" });
});

test("two frames in one chunk, a notification, a server request, an error and a timeout", async () => {
  const written: string[] = [];
  const rpc = new Rpc((text) => written.push(text), 30);
  const seen: unknown[] = [];
  rpc.on("textDocument/publishDiagnostics", (params) => void seen.push(params));
  rpc.on("workspace/configuration", (params) => params.items.map(() => null));
  const failing = rpc.request("textDocument/hover").then(
    () => "resolved",
    (error: Error) => error.message,
  );
  rpc.feed(
    encoder.encode(
      frame({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "file:///a", diagnostics: [] } }) +
        frame({ jsonrpc: "2.0", id: 7, method: "workspace/configuration", params: { items: [{}, {}] } }) +
        frame({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "nope" } }),
    ),
  );
  expect(seen).toEqual([{ uri: "file:///a", diagnostics: [] }]);
  expect(await failing).toBe("nope");
  await Bun.sleep(1);
  expect(bodies(written)).toContainEqual({ jsonrpc: "2.0", id: 7, result: [null, null] });
  rpc.feed(encoder.encode(frame({ jsonrpc: "2.0", id: 8, method: "window/unknown" })));
  await Bun.sleep(1);
  expect(bodies(written).at(-1)).toMatchObject({ id: 8, error: { code: -32601 } });
  await expect(rpc.request("slow")).rejects.toThrow("no answer");
  const late = rpc.request("later");
  rpc.feed(encoder.encode("garbage\r\n\r\n" + frame({ jsonrpc: "2.0", id: 3, result: 1 })));
  expect(await late).toBe(1);
  const pending = rpc.request("gone", undefined);
  rpc.fail("stopped");
  await expect(pending).rejects.toThrow("stopped");
});
