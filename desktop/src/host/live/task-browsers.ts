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
import { BrowserStream, staleView } from "./browser-stream";
import { IsolatedDesktop } from "./isolated-desktop";
import { IsolatedViews } from "./isolated-views";
import { openTaskBrowser, browserPolicyKey } from "../execution/preferences";

export function attachTaskBrowsers(core: DesktopSession) {
  core.taskBrowsers = new LiveTaskBrowsers(core);
}

export class LiveTaskBrowsers implements TaskBrowsers {
  private readonly views: IsolatedViews;
  private readonly streams = new Map<string, BrowserStream>();
  private disposed = false;
  private controlGeneration = 0;

  constructor(
    private readonly core: DesktopSession,
    private readonly launch = () => openTaskBrowser(core),
    desktop = (target: string) => new IsolatedDesktop(target),
  ) {
    this.views = new IsolatedViews(core, {
      desktop,
      canRunTask: (taskId) => this.canRun(taskId, true),
      isDisposed: () => this.disposed,
      announce: (taskId) => this.announce(taskId),
    });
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
    return this.views.watch(taskId, target);
  }

  isLive(taskId: string) {
    const desktop = this.views.get(taskId);
    if (desktop) return this.views.canWatch(taskId, desktop.target);
    const stream = this.streams.get(taskId);
    return !!stream && !stream.closed && this.canRun(taskId) && stream.policyKey === browserPolicyKey(this.core);
  }

  private announce(taskId: string) {
    if (taskId !== this.core.main.id) this.core.taskList.changes.mark(taskId);
    this.core.notify();
  }

  private readonly closeFinished = () => {
    this.views.closeFinished();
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

  async preparePrivateField(taskId: string, origin: string, selector: string) {
    const stream = this.streams.get(taskId);
    if (!stream) throw new Error(staleView);
    const assertAvailable = () => {
      if (this.streams.get(taskId) !== stream || stream.controlled || !this.isLive(taskId) || this.views.has(taskId))
        throw new Error(staleView);
    };
    const field = await stream.serialize(async page => {
      assertAvailable();
      if (page.remote || !page.prepareField) throw new Error(staleView);
      return page.prepareField(origin, selector);
    });
    return {
      dispose: field.dispose,
      execute: (secret: string) => stream.serialize(async () => {
        assertAvailable();
        return field.execute(secret);
      }),
    };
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
    const desktop = this.views.get(request.taskId);
    if (desktop) return this.views.frame(desktop, request);
    if (!this.matches(request)) return { state: "closed" };
    const stream = this.streams.get(request.taskId);
    if (!stream || !this.isLive(request.taskId)) return { state: "waiting" };
    return this.streamFrame(stream, request);
  }

  private async streamFrame(stream: BrowserStream, request: FrameRequest): Promise<BrowserFrame> {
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
