import { CHANNEL_MAX_PAYLOAD_BYTES, channelFrameKinds, type GuestStreamTarget, type HostStreamTarget } from "../../../contracts/autopilot-channel";
import { ChannelStream } from "./channel-stream";
import {
  ChannelProtocolError,
  FrameDecoder,
  channelText,
  channelUtf8,
  decodeCredit,
  encodeFrame,
  type ChannelFrame,
} from "./frames";

const MAX_OPEN_STREAMS = 160;
const MAX_RETIRED_STREAMS = 1024;
const MAX_PENDING_WRITES = 512;
const MAX_PENDING_BYTES = 2 * CHANNEL_MAX_PAYLOAD_BYTES;
const FIRST_HOST_STREAM = 2;
const MAX_STREAM_NUMBER = 0xffff_ffff;

interface ChannelPorts {
  input: ReadableStream<Uint8Array>;
  write: (bytes: Uint8Array) => Promise<void>;
  receiveControl: (text: string) => void;
  openTcp: (stream: ChannelStream, target: GuestStreamTarget) => Promise<void>;
  didClose: (failure: Error) => void;
}

function isTcpHost(host: unknown) {
  return typeof host === "string" && !!host && host.length <= 253;
}

function isTcpPort(port: number) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function readTcpTarget(payload: Uint8Array): GuestStreamTarget {
  const target = JSON.parse(channelUtf8.decode(payload));
  if (target?.target !== "tcp" || !isTcpHost(target.host) || !isTcpPort(target.port))
    throw new ChannelProtocolError("Invalid Autopiloto TCP target");
  return target;
}

function isHarmlessLateFrame(frame: ChannelFrame, didStreamFail: boolean) {
  if (frame.kind === channelFrameKinds.credit) return decodeCredit(frame.payload) !== 0;
  if (frame.kind === channelFrameKinds.end) {
    channelUtf8.decode(frame.payload);
    return true;
  }
  if (!didStreamFail) return false;
  if (frame.kind === channelFrameKinds.data) return true;
  return frame.kind === channelFrameKinds.opened && frame.stream % 2 === 0;
}

export class GuestChannel {
  private readonly decoder = new FrameDecoder();
  private readonly streams = new Map<number, ChannelStream>();
  private readonly retiredStreams = new Map<number, boolean>();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private nextHostStream = FIRST_HOST_STREAM;
  private writeQueue = Promise.resolve();
  private pendingWrites = 0;
  private pendingBytes = 0;
  private failure?: Error;

  constructor(private readonly ports: ChannelPorts) {
    this.reader = ports.input.getReader();
    void this.readFrames().catch((error) => this.close(error));
  }

  async sendControl(message: unknown) {
    return this.sendFrame({ kind: channelFrameKinds.control, stream: 0, payload: channelText.encode(JSON.stringify(message)) });
  }

  openStream(target: HostStreamTarget) {
    if (this.failure) throw this.failure;
    if (this.streams.size >= MAX_OPEN_STREAMS || this.nextHostStream > MAX_STREAM_NUMBER)
      throw new Error("Autopiloto stream limit reached");
    const number = this.nextHostStream;
    this.nextHostStream += 2;
    const stream = this.createStream(number);
    void this.sendFrame({ kind: channelFrameKinds.open, stream: number, payload: channelText.encode(JSON.stringify(target)) })
      .catch((error) => stream.close(error));
    return stream;
  }

  close(failure: Error) {
    if (this.failure) return;
    this.failure = failure;
    for (const stream of this.streams.values()) stream.close(failure);
    void this.reader.cancel().catch(() => undefined);
    this.ports.didClose(failure);
  }

  private async readFrames() {
    for (;;) {
      const { value: bytes, done } = await this.reader.read();
      if (this.failure) return;
      if (done) break;
      this.decoder.receive(bytes, (frame) => {
        if (!this.failure) this.receiveFrame(frame);
      });
    }
    this.decoder.finish();
    this.close(new Error("Autopiloto channel closed"));
  }

  private receiveFrame(frame: ChannelFrame) {
    if (frame.kind === channelFrameKinds.control) return this.ports.receiveControl(channelUtf8.decode(frame.payload));
    if (frame.kind === channelFrameKinds.open) return this.receiveOpen(frame);
    const stream = this.streams.get(frame.stream);
    if (stream) return stream.receiveFrame(frame);
    this.receiveRetiredFrame(frame);
  }

  private receiveRetiredFrame(frame: ChannelFrame) {
    const didFail = this.retiredStreams.get(frame.stream);
    if (didFail === undefined) throw new ChannelProtocolError("Unknown Autopiloto stream");
    if (isHarmlessLateFrame(frame, didFail)) return;
    throw new ChannelProtocolError("Unexpected frame for a closed Autopiloto stream");
  }

  private receiveOpen(frame: ChannelFrame) {
    if (frame.stream % 2 !== 1 || this.streams.has(frame.stream) || this.retiredStreams.has(frame.stream))
      throw new ChannelProtocolError("Invalid guest stream number");
    const target = readTcpTarget(frame.payload);
    if (this.streams.size >= MAX_OPEN_STREAMS) throw new ChannelProtocolError("Too many Autopiloto streams");
    const stream = this.createStream(frame.stream);
    void this.ports.openTcp(stream, target)
      .catch(() => stream.fail("TCP connection denied or closed"))
      .catch((error) => this.close(error));
  }

  private createStream(number: number) {
    const stream = new ChannelStream(number, {
      sendFrame: (frame) => this.sendFrame(frame),
      removeStream: (closedNumber, didFail) => this.retireStream(closedNumber, didFail),
    });
    this.streams.set(number, stream);
    return stream;
  }

  private retireStream(number: number, didFail: boolean) {
    this.streams.delete(number);
    this.retiredStreams.set(number, didFail);
    if (this.retiredStreams.size > MAX_RETIRED_STREAMS)
      this.retiredStreams.delete(this.retiredStreams.keys().next().value!);
  }

  private async sendFrame(frame: ChannelFrame) {
    if (this.failure) throw this.failure;
    const bytes = encodeFrame(frame);
    if (this.pendingWrites >= MAX_PENDING_WRITES || this.pendingBytes + bytes.length > MAX_PENDING_BYTES) {
      const failure = new ChannelProtocolError("Autopiloto write queue limit exceeded");
      this.close(failure);
      throw failure;
    }
    this.pendingWrites++;
    this.pendingBytes += bytes.length;
    const sent = this.writeQueue.then(async () => {
      if (this.failure) throw this.failure;
      await this.ports.write(bytes);
    });
    this.writeQueue = sent.catch((error) => this.close(error));
    try {
      await sent;
    } finally {
      this.pendingWrites--;
      this.pendingBytes -= bytes.length;
    }
  }
}
