import { setTimeout as delay } from "node:timers/promises";
import type { ComputerControlState } from "../../../../src/domain/computer-control/types";
import type { ComputerHelperStart } from "../../contracts/computer-control";
import { agentNotes, agentRefusals } from "./agent-notes";
import { type ComputerHelperEvent } from "./helper-process";

import { hasFailedAs } from "./input-request";
import { SessionChannel } from "./session-channel";

const RETURN_RETRY_MS = 250;

export class ControlHandover {
  pauseCount = 0;
  private hasTakenOver = false;
  private returningControl?: Promise<void>;

  constructor(private readonly channel: SessionChannel) {}

  pauseHelper() {
    void this.channel.helper?.request({ command: "pause" }).catch(() => undefined);
  }

  setPhase(phase: ComputerControlState["phase"]) {
    const { channel } = this;
    channel.continuesAt = undefined;
    channel.phase = phase;
    if (phase === "paused") {
      channel.ports.automatic.cancelEvaluation();
      this.pauseCount++;
      channel.reasonToLookFirst = agentNotes.returned;
      channel.reportPersonActed?.();
      this.returningControl ??= this.returnControl();
    }
    channel.ports.changed();
  }

  waitForReturn() {
    return (this.returningControl ??= this.returnControl());
  }

  async takeBackControl(afterIdleMs?: number) {
    const { channel } = this;
    channel.assertOpen();
    if (!channel.helper) await this.startHelper();
    this.hasTakenOver = false;
    try {
      await channel.request({ command: "resume", afterIdleMs });
      if (channel.hold) return this.pauseHelper();
      this.setPhase(this.hasTakenOver ? "paused" : "active");
    } catch (failure) {
      if (!hasFailedAs(failure, "takeover")) throw failure;
      this.setPhase("paused");
    }
  }

  private async startHelper() {
    const { channel } = this;
    const { ports } = channel;
    this.setPhase("starting");
    try {
      channel.helper = ports.openHelper((event) => this.receiveEvent(event));
      const sharing = ports.sharesDesktop ? { sharesDesktop: true } : {};
      const started = await channel.helper.request({
        command: "start", agent: ports.agent.agent, avatarSeed: channel.avatarSeed, ...sharing,
      });
      channel.assertOpen();
      channel.screens = (started as ComputerHelperStart).screens;
    } catch (failure) {
      channel.end(false);
      throw failure;
    }
  }

  private returnControl() {
    const returning = this.waitToReturn().finally(() => {
      if (this.returningControl === returning) this.returningControl = undefined;
    });
    return returning;
  }

  private async waitToReturn() {
    const { channel } = this;
    try {
      while (channel.phase === "paused" && !channel.closedReason) {
        const hold = channel.hold;
        if (hold) await hold.promise;
        if (channel.closedReason) return;
        const returnsAtOnce = !!hold || channel.ports.sharesDesktop;
        await this.takeBackControl(returnsAtOnce ? undefined : channel.ports.timing.idleBeforeReturnMs);
        if (channel.phase === "paused" && !channel.hold) await delay(RETURN_RETRY_MS);
      }
    } catch (failure) {
      channel.end(false, agentRefusals.lostScreens(failure instanceof Error ? failure.message : String(failure)));
    }
  }

  private receiveEvent(message: ComputerHelperEvent) {
    const { channel } = this;
    if (channel.closedReason) return;
    if (message.event === "closed") return channel.end(true);
    if (message.event === "takeover") return this.receiveTakeover();
    if (channel.phase !== "paused" || channel.hold) return;
    channel.continuesAt = message.event === "returning" ? Date.now() + message.remainingMs : undefined;
    channel.ports.changed();
  }

  private receiveTakeover() {
    const { channel } = this;
    if (channel.ports.sharesDesktop) return channel.reportPersonActed?.();
    this.hasTakenOver = true;
    if (channel.phase === "active") this.setPhase("paused");
  }
}
