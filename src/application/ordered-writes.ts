export class OrderedWrites {
  private lastWrite?: Promise<void>;
  constructor(private readonly tryWrite: (write: () => void) => boolean) {}

  get pending() {
    return !!this.lastWrite;
  }

  run(write: () => void, mayWait: boolean) {
    const previousWrite = this.lastWrite;
    if (!previousWrite) {
      if (!mayWait) return write();
      if (this.tryWrite(write)) return;
    }
    const pending = (async () => {
      if (previousWrite) await previousWrite;
      else await Bun.sleep(20);
      while (!this.tryWrite(write)) await Bun.sleep(20);
    })();
    this.lastWrite = pending;
    void pending.then(() => {
      if (this.lastWrite === pending) this.lastWrite = undefined;
    }, () => {});
  }

  async drain() {
    while (this.lastWrite) {
      const pending = this.lastWrite;
      try {
        await pending;
      } catch (error) {
        if (this.lastWrite === pending) this.lastWrite = undefined;
        throw error;
      }
    }
  }

  async until(attempt: () => boolean) {
    for (;;) {
      await this.drain();
      if (attempt()) return;
      await Bun.sleep(20);
    }
  }
}
