
import { AutopilotSessionPorts } from "./screen-ports";

const IDLE_RENEWAL_INTERVAL_MS = 5_000;
const MILLISECONDS_PER_MINUTE = 60_000;

export class IdleTimer {
  stopsAt?: number;
  lastUsedAt: number;
  private cancelScheduled?: () => void;

  constructor(
    private readonly ports: AutopilotSessionPorts,
    private readonly canSchedule: () => boolean,
    private readonly expire: () => void,
  ) {
    this.lastUsedAt = ports.clock.now();
  }

  cancel() {
    this.cancelScheduled?.();
    this.cancelScheduled = undefined;
    this.stopsAt = undefined;
  }

  schedule() {
    if (!this.canSchedule()) return;
    this.cancel();
    this.lastUsedAt = this.ports.clock.now();
    this.stopsAt = this.lastUsedAt + this.duration;
    this.cancelScheduled = this.ports.clock.after(this.duration, this.expire);
    this.ports.changed();
  }

  renew() {
    if (this.stopsAt === undefined || this.ports.clock.now() - this.lastUsedAt >= IDLE_RENEWAL_INTERVAL_MS) this.schedule();
  }

  private get duration() {
    return this.ports.settings.idleMinutes * MILLISECONDS_PER_MINUTE;
  }
}
