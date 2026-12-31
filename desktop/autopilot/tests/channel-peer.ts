import assert from "node:assert/strict";
import { createConnection, type Socket } from "node:net";
import {
  CHANNEL_HEADER_BYTES,
  CHANNEL_MAX_PAYLOAD_BYTES,
  CHANNEL_STREAM_WINDOW_BYTES,
  channelFrameKinds as kinds,
  type ChannelFrameKind,
  type GuestMessage,
  type GuestRequest,
  type GuestResult,
  type GuestStreamTarget,
  type HostStreamTarget,
} from "../../src/contracts/autopilot-channel";

const CHUNK_BYTES = 32 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

type GuestReply = Extract<GuestMessage, { id: number }>;
type HostStream = {
  credit: number;
  hasEnded: boolean;
  changed: () => void;
  receive: (kind: ChannelFrameKind, payload: Buffer) => void;
};

export class ChannelPeer {
  readonly ready = Promise.withResolvers<void>();
  readonly frames: number[] = [];
  readonly #requests = new Map<number, ReturnType<typeof Promise.withResolvers<GuestReply>>>();
  readonly #streams = new Map<number, HostStream>();
  #nextRequest = 1;
  #nextStream = 2;
  #pending = Buffer.alloc(0);
  readonly #tails = new Map<number, Buffer>();
  hasLeakedSecret = false;

  constructor(
    private readonly output: Bun.FileSink,
    private readonly fixturePort: number,
    private readonly secret: string,
  ) {}

  async readOutput(input: ReadableStream<Uint8Array>) {
    try {
      for await (const chunk of input) this.#readFrames(chunk);
      this.#fail(new Error("Guest channel closed"));
    } catch (error) {
      this.#fail(error);
      throw error;
    }
  }

  async request(command: GuestRequest): Promise<GuestResult> {
    const reply = await this.exchange(command);
    if ("error" in reply) throw new Error(`${command.command}: ${reply.error}`);
    return reply.result;
  }

  async exchange(command: GuestRequest): Promise<GuestReply> {
    const id = this.#nextRequest++;
    const response = Promise.withResolvers<GuestReply>();
    const timer = setTimeout(() => response.reject(new Error(`Timed out waiting for ${command.command}`)), REQUEST_TIMEOUT_MS);
    this.#requests.set(id, response);
    this.#sendJson(kinds.control, 0, { id, ...command });
    try {
      return await response.promise;
    } finally {
      clearTimeout(timer);
      this.#requests.delete(id);
    }
  }

  async importArchive(archive: Buffer) {
    const stream = this.#nextStream;
    this.#nextStream += 2;
    const state = this.#openStream(stream, { target: "import" }, () => {});
    await state.opened;
    await this.#sendBytes(stream, state.flow, archive);
    this.#send(kinds.end, stream);
    await state.ended;
  }

  async exportFile(path: string) {
    const stream = this.#nextStream;
    this.#nextStream += 2;
    const chunks: Buffer[] = [];
    const state = this.#openStream(stream, { target: "export", path }, (chunk) => {
      chunks.push(chunk);
      this.#credit(stream, chunk.length);
    });
    await state.opened;
    this.#send(kinds.end, stream);
    await state.ended;
    return Buffer.concat(chunks);
  }

  #openStream(stream: number, target: HostStreamTarget, receive: (payload: Buffer) => void) {
    const opened = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    void ended.promise.catch(() => {});
    const flow: HostStream = {
      credit: CHANNEL_STREAM_WINDOW_BYTES,
      hasEnded: false,
      changed: () => {},
      receive: (kind, payload) => {
        if (kind === kinds.opened) opened.resolve();
        if (kind === kinds.data) receive(payload);
        if (kind === kinds.end) {
          flow.hasEnded = true;
          flow.changed();
          this.#streams.delete(stream);
          if (payload.length) {
            const error = new Error(payload.toString("utf8"));
            opened.reject(error);
            ended.reject(error);
          } else {
            ended.resolve();
          }
        }
      },
    };
    this.#streams.set(stream, flow);
    this.#sendJson(kinds.open, stream, target);
    return { opened: opened.promise, ended: ended.promise, flow };
  }

  #readFrames(chunk: Uint8Array) {
    this.#pending = Buffer.concat([this.#pending, chunk]);
    while (this.#pending.length >= CHANNEL_HEADER_BYTES) {
      const length = this.#pending.readUInt32BE(5);
      assert.ok(length <= CHANNEL_MAX_PAYLOAD_BYTES);
      const end = CHANNEL_HEADER_BYTES + length;
      if (this.#pending.length < end) return;
      const kind = this.#pending.readUInt8(0) as ChannelFrameKind;
      const stream = this.#pending.readUInt32BE(1);
      const payload = this.#pending.subarray(CHANNEL_HEADER_BYTES, end);
      this.#pending = this.#pending.subarray(end);
      this.#receive(kind, stream, payload);
    }
  }

  #receive(kind: ChannelFrameKind, stream: number, payload: Buffer) {
    if (kind === kinds.control || kind === kinds.data) this.#lookForSecret(stream, payload);
    if (kind === kinds.end) this.#tails.delete(stream);
    if (kind === kinds.control) {
      this.#receiveControl(payload);
    } else if (kind === kinds.open) {
      this.#relayTcp(stream, JSON.parse(payload.toString("utf8")) as GuestStreamTarget);
    } else if (kind === kinds.credit) {
      const flow = this.#streams.get(stream);
      if (flow) {
        flow.credit += payload.readUInt32BE();
        assert.ok(flow.credit <= CHANNEL_STREAM_WINDOW_BYTES);
        flow.changed();
      }
    } else {
      this.#streams.get(stream)?.receive(kind, payload);
    }
  }

  #lookForSecret(stream: number, payload: Buffer) {
    const preceding = this.#tails.get(stream);
    const bytes = preceding ? Buffer.concat([preceding, payload]) : payload;
    this.hasLeakedSecret ||= bytes.includes(this.secret);
    this.#tails.set(stream, Buffer.from(bytes.subarray(-Buffer.byteLength(this.secret) + 1)));
  }

  #receiveControl(payload: Buffer) {
    const text = payload.toString("utf8");
    const message = JSON.parse(text) as GuestMessage;
    if ("event" in message) {
      if (message.event === "ready") {
        assert.equal(message.version, 1);
        this.ready.resolve();
      } else {
        this.frames.push(performance.now());
      }
    } else {
      this.#requests.get(message.id)?.resolve(message);
    }
  }

  #relayTcp(stream: number, target: GuestStreamTarget) {
    assert.equal(stream % 2, 1);
    if (target.target !== "tcp" || target.host !== "127.0.0.1" || target.port !== this.fixturePort) {
      this.#send(kinds.end, stream, Buffer.from("Destination denied"));
      return;
    }
    const socket = createConnection({ host: "127.0.0.1", port: target.port, allowHalfOpen: true });
    this.#attachSocket(stream, socket);
  }

  #attachSocket(stream: number, socket: Socket) {
    const flow: HostStream = {
      credit: CHANNEL_STREAM_WINDOW_BYTES,
      hasEnded: false,
      changed: () => {},
      receive: (kind, payload) => {
        if (kind === kinds.data) socket.write(payload, () => this.#credit(stream, payload.length));
        if (kind === kinds.end && payload.length) socket.destroy();
        if (kind === kinds.end && !payload.length) socket.end();
      },
    };
    this.#streams.set(stream, flow);
    socket.on("connect", () => this.#send(kinds.opened, stream));
    socket.on("error", () => this.#send(kinds.end, stream, Buffer.from("ECONNREFUSED")));
    socket.on("close", () => {
      flow.hasEnded = true;
      flow.changed();
      this.#streams.delete(stream);
    });
    void this.#sendSocket(stream, flow, socket).catch(() => socket.destroy());
  }

  async #sendSocket(stream: number, flow: HostStream, socket: Socket) {
    for await (const bytes of socket) await this.#sendBytes(stream, flow, bytes);
    if (!flow.hasEnded) this.#send(kinds.end, stream);
  }

  async #sendBytes(stream: number, flow: HostStream, bytes: Buffer) {
    for (let offset = 0; offset < bytes.length;) {
      if (flow.hasEnded) throw new Error("Stream closed before upload finished");
      if (flow.credit === 0) {
        await new Promise<void>((resolve) => { flow.changed = resolve; });
        continue;
      }
      const length = Math.min(CHUNK_BYTES, flow.credit, bytes.length - offset);
      flow.credit -= length;
      this.#send(kinds.data, stream, bytes.subarray(offset, offset + length));
      offset += length;
    }
  }

  #credit(stream: number, length: number) {
    const credit = Buffer.alloc(4);
    credit.writeUInt32BE(length);
    this.#send(kinds.credit, stream, credit);
  }

  #sendJson(kind: ChannelFrameKind, stream: number, payload: unknown) {
    this.#send(kind, stream, Buffer.from(JSON.stringify(payload)));
  }

  #send(kind: ChannelFrameKind, stream: number, payload: Buffer = Buffer.alloc(0)) {
    const frame = Buffer.allocUnsafe(CHANNEL_HEADER_BYTES + payload.length);
    frame.writeUInt8(kind);
    frame.writeUInt32BE(stream, 1);
    frame.writeUInt32BE(payload.length, 5);
    payload.copy(frame, CHANNEL_HEADER_BYTES);
    this.output.write(frame);
    void this.output.flush();
  }

  #fail(error: unknown) {
    this.ready.reject(error);
    for (const request of this.#requests.values()) request.reject(error);
  }
}
