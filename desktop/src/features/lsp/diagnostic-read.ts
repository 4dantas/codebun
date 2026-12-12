import type { Diagnostic } from "./shared";

const settleAfterPublicationMs = 600;

export class DiagnosticRead {
  ownsDocument = true;
  readers = 0;
  private latest?: Diagnostic[];
  private readonly listeners = new Set<() => void>();
  private readonly finishers = new Set<() => void>();

  receive(diagnostics: Diagnostic[]): void {
    this.latest = diagnostics;
    for (const listener of [...this.listeners]) listener();
  }

  end(): void {
    this.latest ??= [];
    for (const finish of [...this.finishers]) finish();
  }

  waitForPublication(timeoutMs: number): Promise<Diagnostic[]> {
    return new Promise((resolve) => {
      let settle: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(deadline);
        clearTimeout(settle);
        this.listeners.delete(restartSettle);
        this.finishers.delete(finish);
        resolve(this.latest ?? []);
      };
      const restartSettle = () => {
        clearTimeout(settle);
        settle = setTimeout(finish, settleAfterPublicationMs);
      };
      const deadline = setTimeout(finish, timeoutMs);
      this.listeners.add(restartSettle);
      this.finishers.add(finish);
      if (this.latest) restartSettle();
    });
  }
}
