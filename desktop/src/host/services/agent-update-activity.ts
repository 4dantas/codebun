import type { EngineId } from "../../../../src/domain/types";

export class AgentUpdateActivity {
  private readonly active = new Set<EngineId>();
  private pendingRestart?: () => void;

  get hasPendingRestart() {
    return !!this.pendingRestart;
  }

  isUpdating(engine: EngineId) {
    return this.active.has(engine);
  }

  async track(engine: EngineId, install: () => Promise<void>) {
    this.active.add(engine);
    try {
      await install();
    } finally {
      this.active.delete(engine);
      if (!this.active.size && this.pendingRestart) {
        const restart = this.pendingRestart;
        this.pendingRestart = undefined;
        restart();
      }
    }
  }

  restartWhenIdle(restart: () => void) {
    if (this.active.size) this.pendingRestart = restart;
    else restart();
  }
}
