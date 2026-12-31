import { expect, test } from "bun:test";
import {
  CHANNEL_HEADER_BYTES,
  CHANNEL_MAX_PAYLOAD_BYTES,
  CHANNEL_STREAM_WINDOW_BYTES,
  channelFrameKinds as kinds,
} from "../src/contracts/autopilot-channel";
import { GuestChannel } from "../src/host/autopilot/vm/channel";
import { ChannelStream } from "../src/host/autopilot/vm/channel-stream";
import {
  encodeCredit,
  encodeFrame,
  FrameDecoder,
  emptyPayload,
  type ChannelFrame,
} from "../src/host/autopilot/vm/frames";

function bytes(text: string) {
  return new TextEncoder().encode(text);
}

test("decodes big-endian headers split at any byte with adjacent frames", () => {
  const frames = [
    { kind: kinds.control, stream: 0, payload: bytes('{"event":"ready","version":1}') },
    { kind: kinds.opened, stream: 0x12345678, payload: emptyPayload },
    { kind: kinds.data, stream: 0x12345678, payload: bytes("payload") },
  ];
  const encoded = Buffer.concat(frames.map(encodeFrame));
  expect([...encoded.subarray(0, CHANNEL_HEADER_BYTES)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, frames[0].payload.length]);
  const received: ChannelFrame[] = [];
  const decoder = new FrameDecoder();
  for (const byte of encoded) decoder.receive(Uint8Array.of(byte), (frame) => received.push(frame));
  decoder.finish();
  expect(received.map(encodeFrame)).toEqual(frames.map(encodeFrame));
});

test("rejects oversized headers before reading payload and rejects truncated frames", () => {
  const oversized = Buffer.alloc(CHANNEL_HEADER_BYTES);
  oversized.writeUInt32BE(CHANNEL_MAX_PAYLOAD_BYTES + 1, 5);
  expect(() => new FrameDecoder().receive(oversized, () => undefined)).toThrow("header");
  const decoder = new FrameDecoder();
  decoder.receive(encodeFrame({ kind: kinds.control, stream: 0, payload: bytes("{}") }).subarray(0, -1), () => undefined);
  expect(() => decoder.finish()).toThrow("Truncated");
});

function fakeStream() {
  const sent: ChannelFrame[] = [];
  const retired: number[] = [];
  const stream = new ChannelStream(2, {
    sendFrame: async (frame) => { sent.push(frame); },
    removeStream: (number) => { retired.push(number); },
  });
  stream.receiveFrame({ kind: kinds.opened, stream: 2, payload: emptyPayload });
  return { stream, sent, retired };
}

test("writing blocks at the send window and resumes when the peer grants credit", async () => {
  const { stream, sent } = fakeStream();
  const transferred = stream.write(new Uint8Array(CHANNEL_STREAM_WINDOW_BYTES + 17));
  await Bun.sleep(0);
  expect(sent.map(({ payload }) => payload.length)).toEqual([CHANNEL_STREAM_WINDOW_BYTES]);
  stream.receiveFrame({ kind: kinds.credit, stream: 2, payload: encodeCredit(17) });
  await transferred;
  expect(sent.map(({ payload }) => payload.length)).toEqual([CHANNEL_STREAM_WINDOW_BYTES, 17]);
  expect(() => stream.receiveFrame({ kind: kinds.credit, stream: 2, payload: encodeCredit(CHANNEL_STREAM_WINDOW_BYTES + 1) }))
    .toThrow("credit");
});

test("receiving restores credit after consumption and honors both half-closes", async () => {
  const { stream, sent, retired } = fakeStream();
  const input = stream.read();
  stream.receiveFrame({ kind: kinds.data, stream: 2, payload: new Uint8Array(CHANNEL_STREAM_WINDOW_BYTES) });
  expect((await input.next()).value?.length).toBe(CHANNEL_STREAM_WINDOW_BYTES);
  expect(sent).toEqual([]);
  expect(() => stream.receiveFrame({ kind: kinds.data, stream: 2, payload: bytes("too early") })).toThrow("credit");
  const next = input.next();
  await Bun.sleep(0);
  expect(sent.map(({ kind, payload }) => [kind, ...payload])).toEqual([[kinds.credit, 0, 4, 0, 0]]);
  await stream.end();
  expect(retired).toEqual([]);
  stream.receiveFrame({ kind: kinds.data, stream: 2, payload: bytes("tail") });
  expect([...((await next).value ?? [])]).toEqual([...bytes("tail")]);
  stream.receiveFrame({ kind: kinds.end, stream: 2, payload: emptyPayload });
  expect((await input.next()).done).toBeTrue();
  expect(retired).toEqual([2]);
});

test("uses stream parity, retires the stream on an error, and closes on malformed input", async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const sent: ChannelFrame[] = [];
  const failed = Promise.withResolvers<Error>();
  const input = new ReadableStream<Uint8Array>({ start: (controller) => { source = controller; } });
  const channel = new GuestChannel({
    input,
    write: async (frame) => {
      new FrameDecoder().receive(frame, (decoded) => sent.push(decoded));
    },
    receiveControl: () => undefined,
    openTcp: async (stream) => stream.fail("TCP connection denied"),
    didClose: failed.resolve,
  });
  const exported = channel.openStream({ target: "export", path: "example" });
  await Bun.sleep(0);
  expect(sent[0]?.stream).toBe(2);
  source.enqueue(encodeFrame({ kind: kinds.end, stream: 2, payload: bytes("File not found") }));
  await expect(exported.opened).rejects.toThrow("File not found");
  const target = bytes(JSON.stringify({ target: "tcp", host: "8.8.8.8", port: 443 }));
  source.enqueue(encodeFrame({ kind: kinds.open, stream: 1, payload: target }));
  await Bun.sleep(0);
  expect(sent[1]).toMatchObject({ kind: kinds.end, stream: 1 });
  source.enqueue(encodeFrame({ kind: kinds.open, stream: 4, payload: target }));
  expect((await failed.promise).message).toContain("stream number");
});
