import { CHANNEL_STREAM_WINDOW_BYTES, channelFrameKinds } from "../../../contracts/autopilot-channel";
import {
  ChannelProtocolError,
  channelText,
  channelUtf8,
  decodeCredit,
  emptyPayload,
  encodeCredit,
  type ChannelFrame,
} from "./frames";

type StreamPorts = {
  sendFrame: (frame: ChannelFrame) => Promise<void>;
  removeStream: (stream: number, didFail: boolean) => void;
};

export class ChannelStream {
  private readonly closing = new AbortController();
  private readonly opening = Promise.withResolvers<void>();
  private changed = Promise.withResolvers<void>();
  private sendCredit = CHANNEL_STREAM_WINDOW_BYTES;
  private receiveCredit = CHANNEL_STREAM_WINDOW_BYTES;
  private buffer?: Uint8Array;
  private bufferedBytes = 0;
  private hasOpened = false;
  private didSendEnd = false;
  private didReceiveEnd = false;
  private failure?: Error;

  constructor(private readonly number: number, private readonly ports: StreamPorts) {
    void this.opening.promise.catch(() => undefined);
  }

  get aborted() { return this.closing.signal; }

  get opened() { return this.opening.promise; }

  receiveFrame(frame: ChannelFrame) {
    switch (frame.kind) {
      case channelFrameKinds.opened:
        if (this.number % 2 !== 0 || this.hasOpened) throw new ChannelProtocolError("Unexpected opened frame");
        this.markOpened();
        break;
      case channelFrameKinds.data:
        this.receiveData(frame.payload);
        break;
      case channelFrameKinds.credit:
        this.receiveCreditFrame(decodeCredit(frame.payload));
        break;
      case channelFrameKinds.end:
        this.receiveEnd(frame.payload);
        break;
      default:
        throw new ChannelProtocolError("Unexpected stream frame");
    }
  }

  accept() {
    if (this.failure) throw this.failure;
    this.markOpened();
    return this.sendFrame(channelFrameKinds.opened, emptyPayload);
  }

  async write(bytes: Uint8Array) {
    await this.opened;
    let offset = 0;
    while (offset < bytes.length) {
      if (this.failure) throw this.failure;
      if (this.didSendEnd) throw new Error("Autopiloto stream already ended");
      if (!this.sendCredit) {
        await this.changed.promise;
        continue;
      }
      const length = Math.min(this.sendCredit, bytes.length - offset);
      this.sendCredit -= length;
      await this.sendFrame(channelFrameKinds.data, bytes.subarray(offset, offset + length));
      offset += length;
    }
  }

  async end() {
    if (this.didSendEnd || this.failure) return;
    await this.opened;
    if (this.didSendEnd || this.failure) return;
    this.didSendEnd = true;
    const sent = this.sendFrame(channelFrameKinds.end, emptyPayload);
    this.removeIfEnded();
    await sent;
  }

  async fail(reason: string) {
    if (this.failure || (this.didSendEnd && this.didReceiveEnd)) return;
    this.close(new Error(reason));
    await this.sendFrame(channelFrameKinds.end, channelText.encode(reason));
  }

  close(failure: Error) {
    if (this.failure) return;
    this.failure = failure;
    this.closing.abort(failure);
    this.buffer = undefined;
    this.bufferedBytes = 0;
    this.opening.reject(failure);
    this.ports.removeStream(this.number, true);
    this.notifyChange();
  }

  async *read() {
    await this.opened;
    for (;;) {
      if (this.failure) throw this.failure;
      if (this.bufferedBytes) {
        const chunk = this.buffer!.slice(0, this.bufferedBytes);
        this.bufferedBytes = 0;
        yield chunk;
        if (!this.failure && !this.didReceiveEnd) {
          this.receiveCredit += chunk.length;
          await this.sendFrame(channelFrameKinds.credit, encodeCredit(chunk.length));
        }
      } else if (this.didReceiveEnd) {
        return;
      } else {
        await this.changed.promise;
      }
    }
  }

  private sendFrame(kind: ChannelFrame["kind"], payload: Uint8Array) {
    return this.ports.sendFrame({ kind, stream: this.number, payload });
  }

  private markOpened() {
    this.hasOpened = true;
    this.opening.resolve();
  }

  private receiveData(payload: Uint8Array) {
    if (!this.hasOpened || this.didReceiveEnd || payload.length > this.receiveCredit)
      throw new ChannelProtocolError("Unexpected data or exceeded Autopiloto stream credit");
    this.receiveCredit -= payload.length;
    this.buffer ??= new Uint8Array(CHANNEL_STREAM_WINDOW_BYTES);
    this.buffer.set(payload, this.bufferedBytes);
    this.bufferedBytes += payload.length;
    this.notifyChange();
  }

  private receiveCreditFrame(credit: number) {
    if (!this.hasOpened || !credit || this.sendCredit + credit > CHANNEL_STREAM_WINDOW_BYTES)
      throw new ChannelProtocolError("Invalid Autopiloto stream credit");
    this.sendCredit += credit;
    this.notifyChange();
  }

  private receiveEnd(payload: Uint8Array) {
    if (payload.length) return this.close(new Error(channelUtf8.decode(payload)));
    if (!this.hasOpened || this.didReceiveEnd) throw new ChannelProtocolError("Unexpected end frame");
    this.didReceiveEnd = true;
    this.removeIfEnded();
    this.notifyChange();
  }

  private notifyChange() {
    this.changed.resolve();
    this.changed = Promise.withResolvers<void>();
  }

  private removeIfEnded() {
    if (this.didSendEnd && this.didReceiveEnd) this.ports.removeStream(this.number, false);
  }
}
