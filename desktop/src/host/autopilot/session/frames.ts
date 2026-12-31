import type { ComputerScreenshot } from "../../../../../src/domain/computer-control/types";
import type { AutopilotFrame } from "../../../contracts/autopilot";
import type { ScreenVm } from "../screen-vm";
import type { AutopilotClock } from "./clock";

const FRAME_WAIT_MS = 1_000;
const WATCH_LEASE_MS = 3_000;

let latestSequence = 0;

export class AutopilotFrames {
  private frame?: ComputerScreenshot & { sequence: number };
  private stopWatching?: () => void;
  private cancelLease?: () => void;
  private isClosed = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly clock: AutopilotClock) {}

  async read(vm: ScreenVm | undefined, after?: number): Promise<AutopilotFrame> {
    if (this.isClosed) return { state: "closed" };
    if (!vm) return { state: "waiting" };
    this.extendWatch(vm);
    if (!this.frame || this.frame.sequence === after) await this.waitForFrame();
    if (this.isClosed) return { state: "closed" };
    if (!this.frame) return { state: "waiting" };
    const { sequence, width, height, jpeg } = this.frame;
    return { state: "live", sequence, width, height, ...(sequence === after ? {} : { jpeg }) };
  }

  close() {
    this.isClosed = true;
    this.cancelLease?.();
    this.releaseWatch();
    this.showChange();
  }

  private extendWatch(vm: ScreenVm) {
    this.cancelLease?.();
    this.stopWatching ??= vm.watch((frame) => {
      if (this.isClosed) return;
      this.frame = { ...frame, sequence: ++latestSequence };
      this.showChange();
    });
    this.cancelLease = this.clock.after(WATCH_LEASE_MS, () => this.releaseWatch());
  }

  private releaseWatch() {
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.frame = undefined;
  }

  private waitForFrame() {
    return new Promise<void>((resolve) => {
      const changed = () => {
        cancelTimeout();
        this.listeners.delete(changed);
        resolve();
      };
      const cancelTimeout = this.clock.after(FRAME_WAIT_MS, changed);
      this.listeners.add(changed);
    });
  }

  private showChange() {
    for (const listener of this.listeners) listener();
  }
}
