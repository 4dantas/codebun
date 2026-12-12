import { WindowClosingError, type WindowIntent } from "./window";

export interface ManagedWindow {
  id: number;
  blocksAppUpdate(): boolean;
  requestClose(): void;
  dispose(): Promise<void>;
}

export class WindowManager<Window extends ManagedWindow> {
  private windows = new Map<number, Window>();
  private pending = 0;
  private disposing = new Set<Promise<void>>();
  private closing = false;
  private exitCode = 0;
  private requestClosePending = false;
  private exited = false;
  private finalizing = false;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(
    private create: (intent: WindowIntent, closed: (id: number) => void) => Promise<Window>,
    private exit: (code: number) => void,
    private report: (error: unknown) => void,
    private finalize?: () => Promise<void>,
  ) {}

  async open(intent: WindowIntent) {
    if (this.closing) throw new WindowClosingError("CodeBun is closing");
    this.pending++;
    try {
      let closedWhileOpening = false;
      const window = await this.create(intent, (id) => {
        if (this.windows.has(id)) this.closed(id);
        else closedWhileOpening = true;
      });
      this.windows.set(window.id, window);
      if (closedWhileOpening || this.closing) this.closed(window.id);
      else if (this.requestClosePending) window.requestClose();
      return window;
    } catch (error) {
      if (!this.windows.size && this.pending === 1) this.exitCode = 1;
      throw error;
    } finally {
      this.pending--;
      if (!this.pending) this.requestClosePending = false;
      this.exitWhenEmpty();
    }
  }

  private closed(id: number) {
    const window = this.windows.get(id);
    if (!window) return;
    this.windows.delete(id);
    const cleanup = Promise.resolve().then(() => window.dispose()).catch(this.report);
    this.disposing.add(cleanup);
    void cleanup.then(() => this.disposing.delete(cleanup));
    this.exitWhenEmpty();
  }

  hasAppUpdateBlocker() {
    return (
      this.pending > 0 ||
      [...this.windows.values()].some((window) => window.blocksAppUpdate())
    );
  }

  requestQuit() {
    if (this.closing) return;
    this.requestClosePending = this.pending > 0;
    for (const window of this.windows.values()) window.requestClose();
    this.exitWhenEmpty();
  }

  forceQuit() {
    this.beginShutdown();
    for (const id of this.windows.keys()) this.closed(id);
    this.exitWhenEmpty();
  }

  private beginShutdown() {
    if (this.closing) return;
    this.closing = true;
    this.deadline = setTimeout(() => {
      this.report(new Error("shutdown did not finish in 30 s; exiting"));
      this.exited = true;
      this.exit(1);
    }, 30_000);
  }

  private exitWhenEmpty() {
    if (this.finalizing || this.pending || this.windows.size) return;
    this.beginShutdown();
    this.finalizing = true;
    void (async () => {
      try {
        await Promise.all(this.disposing);
        await this.finalize?.();
      } catch (error) {
        this.report(error);
        this.exitCode = 1;
      }
      if (this.exited) return;
      this.exited = true;
      clearTimeout(this.deadline);
      this.exit(this.exitCode);
    })();
  }
}
