import { randomUUID } from "node:crypto";
import type { BrowserEndpoint } from "./browser-page";

const controlLeaseMs = 5000;
export const staleView = "This live view has expired.";

export class BrowserStream {
  readonly id = randomUUID();
  private queue = Promise.resolve();
  private controlledUntil = 0;
  private page?: BrowserEndpoint;
  private disposed = false;

  get controlled() {
    return this.controlledUntil > Date.now();
  }

  get closed() {
    return this.disposed || !!this.page?.closed;
  }

  setControl(enabled: boolean) {
    this.controlledUntil = enabled ? Date.now() + controlLeaseMs : 0;
  }

  constructor(
    private readonly launch: () => Promise<BrowserEndpoint>,
    private readonly onClosed: () => void,
    readonly policyKey: string,
  ) {}

  serialize<Reply>(operation: (page: BrowserEndpoint) => Promise<Reply>) {
    const pending = this.queue.then(async () => {
      if (this.closed) throw new Error(staleView);
      try {
        if (!this.page) {
          this.page = await this.launch();
          this.page.ended.addEventListener("abort", this.onClosed, { once: true });
        }
      } catch (error) {
        this.close();
        throw error;
      }
      if (this.closed) {
        this.page.close();
        throw new Error(staleView);
      }
      const reply = await operation(this.page);
      if (this.closed) throw new Error(staleView);
      return reply;
    });
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  close() {
    this.disposed = true;
    this.page?.ended.removeEventListener("abort", this.onClosed);
    this.page?.close();
  }
}
