import { randomUUID } from "node:crypto";

export const noticeTiming = { renderTimeoutMs: 10_000, visibleMs: 3_000 };

export class StartNotice {
  readonly id = randomUUID();
  private readonly decision = Promise.withResolvers<boolean>();
  private timer: ReturnType<typeof setTimeout>;
  private isPresented = false;

  constructor(private readonly timing: typeof noticeTiming) {
    this.timer = setTimeout(() => this.cancel(), timing.renderTimeoutMs);
  }

  get ready() {
    return this.decision.promise;
  }

  presented(id: string) {
    if (id !== this.id || this.isPresented) return false;
    this.isPresented = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.decision.resolve(true), this.timing.visibleMs);
    return true;
  }

  cancel() {
    clearTimeout(this.timer);
    this.decision.resolve(false);
  }
}
