import { randomUUID } from "node:crypto";
import { parseBrowserAction } from "../../../../src/adapters/mcp/live-browser";
import type {
  BrowserAction,
  BrowserFrame,
  BrowserTarget,
  ControlRequest,
  FrameRequest,
  InputRequest,
  TaskBrowsers,
} from "../../../../src/ports/live-browser";
import type { DesktopSession } from "../ports/session-port";
import type { BrowserEndpoint } from "./browser-page";
import { IsolatedDesktop } from "./isolated-desktop";
import { openTaskBrowser, browserPolicyKey, executionPolicy } from "../execution/preferences";

const controlLeaseMs = 5000;
const staleView = "This live view has expired.";

class BrowserStream {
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

export function attachTaskBrowsers(core: DesktopSession) {
  core.taskBrowsers = new LiveTaskBrowsers(core);
}

export class LiveTaskBrowsers implements TaskBrowsers {
  private readonly desktops = new Map<string, IsolatedDesktop>();
  private readonly streams = new Map<string, BrowserStream>();
  private disposed = false;
  private controlGeneration = 0;

  constructor(
    private readonly core: DesktopSession,
    private readonly launch = () => openTaskBrowser(core),
    private readonly desktop = (target: string) => new IsolatedDesktop(target),
  ) {
    core.on("change", this.closeFinished);
  }

  private canRun(taskId: string, isolated = false) {
    const task = this.core.taskList.get(taskId);
    return (
      !this.disposed &&
      task?.conversationId === this.core.conversation.id && !!task.isolated === isolated &&
      (task.state === "running" || task.state === "waiting")
    );
  }

  private matches(target: BrowserTarget) {
    return target.conversationId === this.core.conversation.id && this.canRun(target.taskId);
  }

  watchIsolated(taskId: string, target: string) {
    if (!this.canWatch(taskId, target)) return;
    const desktop = this.desktop(target);
    this.desktops.get(taskId)?.close();
    this.desktops.set(taskId, desktop);
    this.announce(taskId);
    return {
      id: desktop.id,
      close: () => {
        if (this.desktops.get(taskId) !== desktop) return;
        this.desktops.delete(taskId);
        desktop.close();
        this.announce(taskId);
      },
    };
  }

  private canWatch(taskId: string, target: string) {
    const principal = this.core.main.id === taskId;
    if (this.disposed || (principal ? !this.core.main.busy : !this.canRun(taskId, true))) return false;
    const policy = executionPolicy(this.core);
    if (principal && policy.mode !== "isolated") return false;
    return policy.live && policy.remoteTargets.includes(target);
  }

  isLive(taskId: string) {
    const desktop = this.desktops.get(taskId);
    if (desktop) return this.canWatch(taskId, desktop.target);
    const stream = this.streams.get(taskId);
    return !!stream && !stream.closed && this.canRun(taskId) && stream.policyKey === browserPolicyKey(this.core);
  }

  private announce(taskId: string) {
    if (taskId !== this.core.main.id) this.core.taskList.changes.mark(taskId);
    this.core.notify();
  }

  private readonly closeFinished = () => {
    for (const [taskId, desktop] of this.desktops) {
      if (this.canWatch(taskId, desktop.target)) continue;
      desktop.close();
      this.desktops.delete(taskId);
      if (taskId !== this.core.main.id) this.core.taskList.changes.mark(taskId);
    }
    for (const [taskId, stream] of this.streams) {
      if (this.isLive(taskId)) continue;
      stream.close();
      this.streams.delete(taskId);
    }
  };

  private requireStream(target: BrowserTarget & { streamId: string }) {
    const stream = this.streams.get(target.taskId);
    if (!this.matches(target) || !stream || stream.id !== target.streamId || !this.isLive(target.taskId))
      throw new Error(staleView);
    return stream;
  }

  async perform(taskId: string, action: BrowserAction) {
    if (!this.canRun(taskId)) throw new Error(staleView);
    this.closeFinished();
    let stream = this.streams.get(taskId);
    if (!stream) {
      if (action.type === "close") return { closed: true as const };
      if (action.type !== "open") throw new Error("Open the live browser first.");
      const policyKey = browserPolicyKey(this.core);
      if (!policyKey) throw new Error("Live browser disabled by execution settings");
      stream = new BrowserStream(this.launch, () => this.dropClosedStream(taskId), policyKey);
      this.streams.set(taskId, stream);
      this.announce(taskId);
    }
    return this.performInStream(taskId, stream, action);
  }

  private dropClosedStream(taskId: string) {
    if (!this.streams.get(taskId)?.closed) return;
    this.streams.delete(taskId);
    this.announce(taskId);
  }

  private async performInStream(taskId: string, stream: BrowserStream, action: BrowserAction) {
    try {
      const reply = await stream.serialize(async (page) => {
        if (stream.controlled) throw new Error("The user controls the browser. Wait for control to return.");
        if (action.type === "close") return { closed: true as const };
        return page.act(action);
      });
      if ("closed" in reply) stream.close();
      return reply;
    } finally {
      this.dropClosedStream(taskId);
    }
  }

  async frame(request: FrameRequest): Promise<BrowserFrame> {
    const desktop = this.desktops.get(request.taskId);
    if (desktop) {
      const visible = () => this.desktops.get(request.taskId) === desktop &&
        this.core.conversation.id === request.conversationId && this.canWatch(request.taskId, desktop.target);
      if (!visible()) return { state: "closed" };
      const frame = await desktop.frame(request);
      return visible() ? frame : { state: "closed" };
    }
    if (!this.matches(request)) return { state: "closed" };
    const stream = this.streams.get(request.taskId);
    if (!stream || !this.isLive(request.taskId)) return { state: "waiting" };
    const frame = await stream.serialize(async (page) => {
      const sameStream = request.streamId === stream.id;
      if (sameStream && stream.controlled) stream.setControl(true);
      return { remote: page.remote, ...(await page.frame(sameStream ? request.after : undefined)) };
    });
    if (!this.matches(request) || !this.isLive(request.taskId) || stream.closed) return { state: "closed" };
    return { state: "live", streamId: stream.id, controlled: stream.controlled, ...frame };
  }

  async control(request: ControlRequest) {
    const stream = this.requireStream(request);
    const generation = this.controlGeneration;
    await stream.serialize(async () => {
      if (generation !== this.controlGeneration) throw new Error(staleView);
      stream.setControl(request.enabled === true);
    });
  }

  async input(request: InputRequest) {
    const stream = this.requireStream(request);
    const input = parseBrowserAction(request.input);
    if (input.type === "open" || input.type === "close" || input.type === "view")
      throw new Error("Invalid browser input");
    await stream.serialize(async (page) => {
      if (!stream.controlled) throw new Error("Take control of the live browser first.");
      await page.dispatch(input);
    });
  }

  releaseControls() {
    this.controlGeneration++;
    for (const stream of this.streams.values()) stream.setControl(false);
  }

  dispose() {
    this.core.off("change", this.closeFinished);
    this.disposed = true;
    this.closeFinished();
  }
}
