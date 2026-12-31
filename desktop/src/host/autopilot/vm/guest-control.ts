import type { ComputerScreenshot } from "../../../../../src/domain/computer-control/types";
import type {
  GuestCommandReport,
  GuestPage,
  GuestRequest,
  GuestResult,
} from "../../../contracts/autopilot-channel";
import type { ComputerHelperRequest, ComputerHelperResult } from "../../../contracts/computer-control";
import { ComputerHelperFailure, ComputerHelperReplies } from "../../computer-control/helper-process";
import { checkGuestResult, readGuestMessage } from "./control-messages";
import { beforeDeadline } from "./deadline";
import { ChannelProtocolError } from "./frames";

const REQUEST_TIMEOUT_MS = 180_000;
const RUN_RESPONSE_GRACE_MS = 15_000;
const MAX_TIMER_MS = 2_147_483_647;
const WATCH_FRAMES_PER_SECOND = 12;
const MAX_PENDING_REQUESTS = 128;

type ControlPorts = {
  sendControl: (message: unknown) => Promise<void>;
  close: (failure: Error) => void;
};

export class GuestControl {
  private readonly readyReply = Promise.withResolvers<void>();
  private readonly replies = new ComputerHelperReplies(() => undefined);
  private readonly commands = new Map<number, GuestRequest["command"]>();
  private readonly frameWatchers = new Set<(frame: ComputerScreenshot) => void>();
  private isReady = false;
  private failure?: ComputerHelperFailure;

  constructor(private readonly ports: ControlPorts) {
    void this.ready.catch(() => undefined);
  }

  get ready() { return this.readyReply.promise; }

  get canRequest() { return this.isReady && !this.failure; }

  receive(text: string) {
    const message = readGuestMessage(text);
    if ("event" in message) {
      if (message.event === "ready" && !this.isReady) {
        this.isReady = true;
        this.readyReply.resolve();
      } else if (message.event === "frame" && this.isReady) {
        const { jpeg, width, height } = message;
        for (const showFrame of this.frameWatchers) {
          try { showFrame({ jpeg, width, height }); } catch { continue; }
        }
      } else {
        throw new ChannelProtocolError("Unexpected Autopiloto guest event");
      }
      return;
    }
    const command = this.commands.get(message.id);
    if (!command) throw new ChannelProtocolError("Unexpected Autopiloto reply ID");
    if ("result" in message) checkGuestResult(command, message.result);
    this.commands.delete(message.id);
    this.replies.receive(text);
  }

  request(request: ComputerHelperRequest, timeoutMs?: number): Promise<ComputerHelperResult>;
  request(request: Extract<GuestRequest, { command: "open" | "page" }>): Promise<GuestPage>;
  request(request: Extract<GuestRequest, { command: "run" }>): Promise<GuestCommandReport>;
  request(request: GuestRequest, timeoutMs?: number): Promise<GuestResult>;
  async request(request: GuestRequest, timeoutMs = requestTimeout(request)): Promise<GuestResult> {
    if (this.failure) throw this.failure;
    if (this.commands.size >= MAX_PENDING_REQUESTS) throw new Error("Too many pending Autopiloto requests");
    const { id, reply } = this.replies.expect();
    this.commands.set(id, request.command);
    const timer = setTimeout(() => this.ports.close(new Error(`Autopiloto ${request.command} timed out`)), timeoutMs);
    void this.ports.sendControl({ ...request, id }).catch((error) => this.ports.close(error));
    try {
      return await reply;
    } finally {
      clearTimeout(timer);
      this.commands.delete(id);
    }
  }

  requestHelper(request: ComputerHelperRequest, signal: AbortSignal) {
    return beforeDeadline(this.request(request), requestTimeout(request), "Autopiloto helper timed out", signal);
  }

  watch(showFrame: (frame: ComputerScreenshot) => void) {
    if (this.failure) return () => undefined;
    const watcher = (frame: ComputerScreenshot) => showFrame(frame);
    this.frameWatchers.add(watcher);
    if (this.frameWatchers.size === 1) this.setWatch(true);
    return () => {
      if (this.frameWatchers.delete(watcher) && !this.frameWatchers.size) this.setWatch(false);
    };
  }

  close(failure: Error) {
    this.failure = new ComputerHelperFailure("closed", failure.message);
    this.readyReply.reject(failure);
    this.replies.rejectAll(this.failure);
    this.frameWatchers.clear();
  }

  private setWatch(isEnabled: boolean) {
    void this.request({ command: "watch", isEnabled, framesPerSecond: WATCH_FRAMES_PER_SECOND }).catch(() => undefined);
  }
}

function requestTimeout(request: GuestRequest) {
  const expectedMs = request.command === "run" ? request.timeoutMs :
    request.command === "resume" ? request.afterIdleMs : undefined;
  if (expectedMs === undefined || !Number.isFinite(expectedMs)) return REQUEST_TIMEOUT_MS;
  return Math.min(MAX_TIMER_MS, Math.max(REQUEST_TIMEOUT_MS, expectedMs + RUN_RESPONSE_GRACE_MS));
}
