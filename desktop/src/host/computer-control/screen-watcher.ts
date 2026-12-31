import type { ComputerScreenshot } from "../../../../src/domain/computer-control/types";
import type { ComputerActionOutcome } from "../../../../src/ports/computer-control";
import { agentRefusals } from "./agent-notes";

import { hasFailedAs } from "./input-request";
import { SessionChannel } from "./session-channel";
import { ControlHandover } from "./control-handover";

export class ScreenWatcher {
  constructor(
    private readonly channel: SessionChannel,
    private readonly handover: ControlHandover,
  ) {}

  async lookAt(screen = this.channel.currentScreen + 1): Promise<ComputerActionOutcome> {
    const { channel } = this;
    if (!channel.screens[screen - 1]) throw new Error(agentRefusals.missingScreen(screen, channel.screens.length));
    channel.currentScreen = screen - 1;
    channel.reasonToLookFirst = undefined;
    channel.show("screenshot");
    const outcome = await this.look();
    if (channel.screens.length === 1) return outcome;
    const screens = channel.screens.map(({ name, isPrimary, x, y }, index) => ({ screen: index + 1, name, isPrimary, x, y }));
    return { ...outcome, screens };
  }

  async look(note?: string): Promise<ComputerActionOutcome> {
    const { channel } = this;
    let screenshot: ComputerScreenshot | undefined;
    while (!screenshot) {
      channel.assertOpen();
      if (channel.phase === "paused") await this.handover.waitForReturn();
      else screenshot = await this.takeScreenshot();
    }
    channel.assertOpen();
    const reason = note ?? channel.reasonToLookFirst;
    channel.reasonToLookFirst = undefined;
    return {
      ...screenshot,
      ...(channel.screens.length > 1 ? { screen: channel.currentScreen + 1 } : {}),
      ...(reason ? { note: reason } : {}),
    };
  }

  private async takeScreenshot() {
    try {
      const pausesBefore = this.handover.pauseCount;
      const screenshot = (await this.channel.request({ command: "screenshot", screen: this.channel.currentScreen })) as ComputerScreenshot;
      return this.handover.pauseCount === pausesBefore ? screenshot : undefined;
    } catch (failure) {
      if (!hasFailedAs(failure, "takeover")) throw failure;
      this.handover.setPhase("paused");
      return undefined;
    }
  }
}
