import { type InputApproval } from "./approved-inputs";
import { setTimeout as delay } from "node:timers/promises";
import { rememberTyping } from "../../../../src/domain/computer-control/critical-actions";
import type { ComputerInput, ForeseenInput } from "../../../../src/domain/computer-control/types";
import type { ComputerActionOutcome } from "../../../../src/ports/computer-control";
import type { ComputerHelperRequest, UnchangedScreenPart } from "../../contracts/computer-control";
import { stepDetail } from "./action-approval";
import { agentNotes, agentRefusals } from "./agent-notes";

import { pointOf, isTouchGesture, isTyping, withoutField, hasFailedAs, requestInput } from "./input-request";
import { SessionParts } from "./session-parts";
import { CriticalConfirmation } from "./critical-confirmation";
import { SCREEN_SETTLE_MS } from "./control-session";

const MAX_SCREEN_CHANGES_IN_A_ROW = 2;
const MAX_GAP_ATTEMPTS = 4;

export class InputDelivery {
  private readonly confirmation: CriticalConfirmation;
  private screenChangesInARow = 0;
  private textTypedSoFar = "";

  constructor(private readonly parts: SessionParts) {
    this.confirmation = new CriticalConfirmation(parts);
  }

  forgetApprovedSequence() {
    this.confirmation.approvedInputs.clearSequence();
  }

  async deliver(requested: ComputerInput, next?: ForeseenInput[]): Promise<ComputerActionOutcome> {
    const input = this.prepareInput(requested);
    const approval = await this.confirmation.confirm(input, this.textTypedSoFar, next);
    if (this.parts.channel.reasonToLookFirst) return this.parts.watcher.look();
    return this.send(input, approval);
  }

  private prepareInput(requested: ComputerInput) {
    const { sharesDesktop } = this.parts.channel.ports;
    const input = sharesDesktop ? requested : withoutField(requested);
    if (sharesDesktop && isTyping(input) && !(pointOf(input) && input.target))
      throw new Error(agentRefusals.missingField);
    this.confirmation.approvedInputs.assertAllowed(input);
    return input;
  }

  private requiredStability(input: ComputerInput, wasApproved: boolean): UnchangedScreenPart {
    const isScreenAlwaysChanging = this.screenChangesInARow >= MAX_SCREEN_CHANGES_IN_A_ROW;
    if (wasApproved) return isScreenAlwaysChanging ? "target" : "screen";
    return isScreenAlwaysChanging || input.type === "scroll" ? "nothing" : "target";
  }

  private async send(input: ComputerInput, approval?: InputApproval): Promise<ComputerActionOutcome> {
    const { channel, watcher } = this.parts;
    if (channel.phase === "paused" || (approval?.isAutomatic && !channel.ports.automatic.status)) return watcher.look();
    const reason = approval?.step.reason;
    channel.show(input.type, stepDetail(input, reason));
    const { sharesDesktop, duringInput } = channel.ports;
    const request = requestInput(input, this.requiredStability(input, !!approval), sharesDesktop);
    try {
      if (sharesDesktop) await this.sendInAPause(request, isTouchGesture(input), approval);
      else await duringInput(() => channel.request(request));
    } catch (failure) {
      return this.recoverFromRefusedInput(failure, input, approval);
    }
    this.spend(approval);
    this.screenChangesInARow = 0;
    this.textTypedSoFar = reason === "secret" ? "" : rememberTyping(this.textTypedSoFar, input);
    await delay(SCREEN_SETTLE_MS);
    return watcher.look(approval?.foreseenCount ? agentNotes.sequenceApproved : undefined);
  }

  private spend(approval?: InputApproval) {
    if (approval) this.confirmation.approvedInputs.spend(approval.step);
  }

  private recoverFromRefusedInput(failure: unknown, input: ComputerInput, approval?: InputApproval) {
    const { watcher } = this.parts;
    if (hasFailedAs(failure, "personActive")) return watcher.look(agentNotes.personBusy);
    if (hasFailedAs(failure, "takeover")) {
      this.spend(approval);
      return this.lookAfterInterruption(input);
    }
    if (!hasFailedAs(failure, "screenChanged")) throw failure;
    this.screenChangesInARow++;
    return watcher.look(agentNotes.screenChanged);
  }

  private lookAfterInterruption(input: ComputerInput) {
    const { channel, handover, watcher } = this.parts;
    if (input.type === "text") this.textTypedSoFar = rememberTyping(this.textTypedSoFar, input);
    if (!channel.ports.sharesDesktop) handover.setPhase("paused");
    return watcher.look(agentNotes.interrupted);
  }

  private async sendInAPause(request: ComputerHelperRequest, isTouch: boolean, approval?: InputApproval) {
    const { channel } = this.parts;
    for (let attempt = 1; ; attempt++) {
      await this.waitForGap();
      if (approval?.isAutomatic && !channel.ports.automatic.status)
        throw new Error("Automatic permissions were turned off. Look at the screen again.");
      try {
        return await (isTouch ? channel.request(request) : channel.ports.duringInput(() => channel.request(request)));
      } catch (failure) {
        if (!hasFailedAs(failure, "personActive") || attempt === MAX_GAP_ATTEMPTS) throw failure;
      }
    }
  }

  private async waitForGap() {
    const { channel } = this.parts;
    const notice = setTimeout(() => this.showWaitingForPerson(true), channel.ports.timing.gapNoticeMs);
    try {
      await channel.request({ command: "waitForGap" });
    } finally {
      clearTimeout(notice);
      this.showWaitingForPerson(false);
    }
  }

  private showWaitingForPerson(isWaiting: boolean) {
    const { channel } = this.parts;
    if (channel.isWaitingForPerson === isWaiting) return;
    channel.isWaitingForPerson = isWaiting;
    channel.ports.changed();
  }
}
