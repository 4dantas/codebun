import {
  CHANNEL_HEADER_BYTES,
  CHANNEL_MAX_PAYLOAD_BYTES,
  CHANNEL_STREAM_WINDOW_BYTES,
  channelFrameKinds,
  type ChannelFrameKind,
} from "../../../contracts/autopilot-channel";

export interface ChannelFrame {
  kind: ChannelFrameKind;
  stream: number;
  payload: Uint8Array;
}

const STREAM_OFFSET = 1;
const LENGTH_OFFSET = 5;
const CREDIT_BYTES = 4;

export class ChannelProtocolError extends Error {}

function validateFrameHeader(kind: number, stream: number, length: number): asserts kind is ChannelFrameKind {
  const isControl = kind === channelFrameKinds.control;
  const isUnknownKind = kind > channelFrameKinds.credit;
  if (isUnknownKind || length > CHANNEL_MAX_PAYLOAD_BYTES || isControl !== (stream === 0))
    throw new ChannelProtocolError("Invalid Autopiloto frame header");
  if (!isValidLength(kind, length)) throw new ChannelProtocolError("Invalid Autopiloto frame length");
}

function isValidLength(kind: number, length: number) {
  switch (kind) {
    case channelFrameKinds.opened:
      return length === 0;
    case channelFrameKinds.credit:
      return length === CREDIT_BYTES;
    case channelFrameKinds.data:
      return length > 0 && length <= CHANNEL_STREAM_WINDOW_BYTES;
    case channelFrameKinds.open:
    case channelFrameKinds.control:
      return length > 0;
    default:
      return true;
  }
}

export function encodeFrame(frame: ChannelFrame): Uint8Array {
  validateFrameHeader(frame.kind, frame.stream, frame.payload.length);
  const bytes = Buffer.allocUnsafe(CHANNEL_HEADER_BYTES + frame.payload.length);
  bytes.writeUInt8(frame.kind, 0);
  bytes.writeUInt32BE(frame.stream, STREAM_OFFSET);
  bytes.writeUInt32BE(frame.payload.length, LENGTH_OFFSET);
  bytes.set(frame.payload, CHANNEL_HEADER_BYTES);
  return bytes;
}

export class FrameDecoder {
  private readonly header = Buffer.alloc(CHANNEL_HEADER_BYTES);
  private headerBytes = 0;
  private frame?: ChannelFrame;
  private payloadBytes = 0;

  receive(bytes: Uint8Array, receiveFrame: (frame: ChannelFrame) => void) {
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.frame) {
        const end = Math.min(bytes.length, offset + CHANNEL_HEADER_BYTES - this.headerBytes);
        this.header.set(bytes.subarray(offset, end), this.headerBytes);
        this.headerBytes += end - offset;
        offset = end;
        if (this.headerBytes < CHANNEL_HEADER_BYTES) return;
        this.frame = this.readHeader();
      }
      const end = Math.min(bytes.length, offset + this.frame.payload.length - this.payloadBytes);
      this.frame.payload.set(bytes.subarray(offset, end), this.payloadBytes);
      this.payloadBytes += end - offset;
      offset = end;
      if (this.payloadBytes === this.frame.payload.length) this.deliverFrame(receiveFrame);
    }
  }

  finish() {
    if (this.headerBytes !== 0) throw new ChannelProtocolError("Truncated Autopiloto frame");
  }

  private readHeader(): ChannelFrame {
    const kind = this.header.readUInt8(0);
    const stream = this.header.readUInt32BE(STREAM_OFFSET);
    const length = this.header.readUInt32BE(LENGTH_OFFSET);
    validateFrameHeader(kind, stream, length);
    return { kind, stream, payload: Buffer.allocUnsafe(length) };
  }

  private deliverFrame(receiveFrame: (frame: ChannelFrame) => void) {
    const frame = this.frame!;
    this.frame = undefined;
    this.headerBytes = 0;
    this.payloadBytes = 0;
    receiveFrame(frame);
  }
}

export const emptyPayload = new Uint8Array();
export const channelText = new TextEncoder();
export const channelUtf8 = new TextDecoder("utf-8", { fatal: true });

export function encodeCredit(credit: number) {
  const payload = Buffer.allocUnsafe(CREDIT_BYTES);
  payload.writeUInt32BE(credit);
  return payload;
}

export function decodeCredit(payload: Uint8Array) {
  return new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0);
}
