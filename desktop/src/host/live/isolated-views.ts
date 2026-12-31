import type { BrowserFrame, FrameRequest } from "../../../../src/ports/live-browser";
import { executionPolicy } from "../execution/preferences";
import type { DesktopSession } from "../ports/session-port";
import type { IsolatedDesktop } from "./isolated-desktop";

interface IsolatedViewPorts {
  desktop: (target: string) => IsolatedDesktop;
  canRunTask(taskId: string): boolean;
  isDisposed(): boolean;
  announce(taskId: string): void;
}

export class IsolatedViews {
  private readonly desktops = new Map<string, IsolatedDesktop>();

  constructor(
    private readonly core: DesktopSession,
    private readonly ports: IsolatedViewPorts,
  ) {}

  has(taskId: string) {
    return this.desktops.has(taskId);
  }

  get(taskId: string) {
    return this.desktops.get(taskId);
  }

  watch(taskId: string, target: string) {
    if (!this.canWatch(taskId, target)) return;
    const desktop = this.ports.desktop(target);
    this.desktops.get(taskId)?.close();
    this.desktops.set(taskId, desktop);
    this.ports.announce(taskId);
    return {
      id: desktop.id,
      close: () => {
        if (this.desktops.get(taskId) !== desktop) return;
        this.desktops.delete(taskId);
        desktop.close();
        this.ports.announce(taskId);
      },
    };
  }

  canWatch(taskId: string, target: string) {
    const principal = this.core.main.id === taskId;
    if (!this.isWatchableActor(taskId, principal)) return false;
    const policy = executionPolicy(this.core);
    if (principal && policy.mode !== "isolated") return false;
    return policy.live && policy.remoteTargets.includes(target);
  }

  private isWatchableActor(taskId: string, principal: boolean) {
    if (this.ports.isDisposed()) return false;
    return principal ? !!this.core.main.busy : this.ports.canRunTask(taskId);
  }

  closeFinished() {
    for (const [taskId, desktop] of this.desktops) {
      if (this.canWatch(taskId, desktop.target)) continue;
      desktop.close();
      this.desktops.delete(taskId);
      if (taskId !== this.core.main.id) this.core.taskList.changes.mark(taskId);
    }
  }

  async frame(desktop: IsolatedDesktop, request: FrameRequest): Promise<BrowserFrame> {
    const visible = () => this.desktops.get(request.taskId) === desktop &&
      this.core.conversation.id === request.conversationId && this.canWatch(request.taskId, desktop.target);
    if (!visible()) return { state: "closed" };
    const frame = await desktop.frame(request);
    return visible() ? frame : { state: "closed" };
  }
}
