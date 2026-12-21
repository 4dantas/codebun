import { workerResponse } from "../machines/worker-response";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  liveViewport,
  type BrowserFrame,
  type FrameRequest,
} from "../../../../src/ports/live-browser";
import { isThisComputer } from "../../contracts/local-executor";
import { maxJpegCharacters, remoteCapture } from "../../contracts/live-frame";
import {
  captureDesktop,
  displayHeader,
  displayPath,
} from "../execution/desktop-capture";
import { machineDirectory } from "../execution/preferences";
import { MachineChannel } from "../machines/channel";
import { isVirtualMachine, savedSshDestination } from "../machines/profiles";
import { browserCredentials, workerAddress } from "./remote-browser";

const FRAME_TIMEOUT_MS = 12_000;
const CAPTURE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
const CAPTURE_FAILURE_TOLERANCE = 3;

async function pairedCapture(
  directory: string,
  screen: string,
  signal: AbortSignal,
) {
  const endpoint = workerAddress(
    readFileSync(join(directory, "worker"), "utf8").trim(),
  );
  endpoint.protocol = "https:";
  endpoint.pathname = displayPath;
  const response = await fetch(endpoint, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(FRAME_TIMEOUT_MS)]),
    headers: { [displayHeader]: screen },
    tls: browserCredentials(directory),
    redirect: "error",
  });
  return remoteCapture.parse(await workerResponse(response, maxJpegCharacters))
    .jpeg;
}

function isLocalTarget(target: string) {
  if (isThisComputer(target)) return true;
  try {
    return isVirtualMachine(machineDirectory(target));
  } catch {
    return false;
  }
}

export class IsolatedDesktop {
  readonly id = randomUUID();
  private readonly lifetime = new AbortController();
  private channel?: MachineChannel;
  private pending?: Promise<string | undefined>;
  private sequence = 0;
  private previous?: string;
  private failureCount = 0;
  private nextCaptureAt = 0;

  constructor(readonly target: string) {}

  protected retryDelayMs(failureCount: number) {
    const index = Math.min(
      failureCount - 1,
      CAPTURE_RETRY_DELAYS_MS.length - 1,
    );
    return CAPTURE_RETRY_DELAYS_MS[index]!;
  }

  protected async captureScreen(): Promise<string | undefined> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    if (isLocalTarget(this.target))
      return captureDesktop(this.id, signal);
    const directory = machineDirectory(this.target);
    const address = savedSshDestination(directory);
    if (!address) return pairedCapture(directory, this.id, signal);
    if (!this.channel || this.channel.ended.aborted)
      this.channel = await MachineChannel.open(address, signal, "display");
    const reply = await this.channel.request(
      { action: "display", screen: this.id },
      FRAME_TIMEOUT_MS,
      signal,
    );
    return remoteCapture.parse(reply).jpeg;
  }

  private liveFrame(request: FrameRequest, jpeg: string): BrowserFrame {
    const unchanged =
      request.streamId === this.id && request.after === this.sequence;
    return {
      state: "live",
      desktop: true,
      controlled: false,
      remote: !isLocalTarget(this.target),
      streamId: this.id,
      sequence: this.sequence,
      ...liveViewport,
      ...(!unchanged && { jpeg }),
    };
  }

  private failureFrame(request: FrameRequest): BrowserFrame {
    if (
      this.previous !== undefined &&
      this.failureCount <= CAPTURE_FAILURE_TOLERANCE
    )
      return this.liveFrame(request, this.previous);
    return { state: "waiting", desktop: true };
  }

  async frame(request: FrameRequest): Promise<BrowserFrame> {
    if (this.lifetime.signal.aborted) return { state: "closed" };
    if (!this.pending && Date.now() < this.nextCaptureAt)
      return this.failureFrame(request);
    const startedCapture = !this.pending;
    this.pending ??= this.captureScreen()
      .catch(() => undefined)
      .finally(() => {
        this.pending = undefined;
      });
    const jpeg = await this.pending;
    if (this.lifetime.signal.aborted) return { state: "closed" };
    if (!jpeg) {
      if (startedCapture) {
        this.failureCount++;
        this.nextCaptureAt =
          Date.now() + this.retryDelayMs(this.failureCount);
      }
      return this.failureFrame(request);
    }
    this.failureCount = 0;
    this.nextCaptureAt = 0;
    if (this.previous !== jpeg) {
      this.previous = jpeg;
      this.sequence++;
    }
    return this.liveFrame(request, jpeg);
  }

  close() {
    this.lifetime.abort();
    this.channel?.close();
    this.previous = undefined;
    this.failureCount = 0;
    this.nextCaptureAt = 0;
  }
}
