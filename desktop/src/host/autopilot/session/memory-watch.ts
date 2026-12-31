
import { AutopilotScreenState } from "./screen-state";

const MEMORY_CHECK_MS = 15_000;

export class MemoryWatch {
  private cancelScheduled?: () => void;

  constructor(
    private readonly screen: AutopilotScreenState,
    private readonly expire: () => void,
  ) {}

  schedule() {
    this.cancelScheduled = this.screen.ports.clock.after(MEMORY_CHECK_MS, () => void this.check());
  }

  cancel() {
    this.cancelScheduled?.();
  }

  private async check() {
    const { screen } = this;
    if (screen.isStopped) return;
    const isLow = await screen.ports.vms.isMemoryLow().catch(() => false);
    if (screen.isStopped) return;
    if (isLow && screen.phase === "idle" && !screen.pendingSteps) this.expire();
    else this.schedule();
  }
}
