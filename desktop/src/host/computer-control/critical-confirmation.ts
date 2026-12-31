import { ApprovedInputs, type InputApproval } from "./approved-inputs";
import { findCriticalReason } from "../../../../src/domain/computer-control/critical-actions";
import type { ComputerInput, ForeseenInput } from "../../../../src/domain/computer-control/types";
import { describeInput, describeSequence } from "./action-approval";
import { agentRefusals } from "./agent-notes";

import { pointOf, pointerPreview } from "./input-request";
import { SessionParts } from "./session-parts";

export class CriticalConfirmation {
  readonly approvedInputs = new ApprovedInputs();

  constructor(private readonly parts: SessionParts) {}

  async confirm(input: ComputerInput, textTypedSoFar: string, next?: ForeseenInput[]): Promise<InputApproval | undefined> {
    const reason = findCriticalReason(input, textTypedSoFar);
    if (!reason) return;
    const first = { input, reason };
    const foreseen = next ? this.approvedInputs.foresee(first, next, textTypedSoFar) : [];
    const approved = this.approvedInputs.approvedStepsFor(input, this.parts.channel.currentScreen);
    const covering = this.approvedInputs.findApproved(approved, first);
    if (covering && foreseen.every((step) => this.approvedInputs.findApproved(approved, step)))
      return { step: covering, foreseenCount: 0 };
    const { channel } = this.parts;
    if (channel.ports.automatic.status) {
      const allows = await channel.ports.automatic.allows(input, `Copiloto: monitor ${channel.currentScreen + 1}`, foreseen.length);
      channel.assertOpen();
      if (channel.reasonToLookFirst) return;
      if (allows) return { step: first, foreseenCount: 0, isAutomatic: true };
    }
    return this.askPerson(first, foreseen, approved);
  }

  private async pointAt(input: ComputerInput) {
    const { channel } = this.parts;
    channel.activity = input.type;
    channel.activityDetail = undefined;
    channel.preview = pointerPreview(input, channel.screens[channel.currentScreen]);
    const point = pointOf(input);
    if (point) await channel.request({ command: "point", ...point });
  }

  private async askPerson(
    first: Parameters<ApprovedInputs["foresee"]>[0],
    foreseen: ReturnType<ApprovedInputs["foresee"]>,
    approved: ReturnType<ApprovedInputs["approvedStepsFor"]>,
  ): Promise<InputApproval | undefined> {
    const { channel, handover } = this.parts;
    const { input, reason } = first;
    await this.pointAt(input);
    if (channel.reasonToLookFirst) return;
    const steps = [first, ...foreseen];
    const prompt = foreseen.length
      ? describeSequence(input, steps, channel.ports.sharesDesktop)
      : describeInput(input, reason);
    const isAllowed = await channel.ask(prompt);
    channel.preview = undefined;
    if (!isAllowed) {
      channel.activity = "screenshot";
      this.approvedInputs.refuse(steps);
    }
    await handover.takeBackControl();
    if (!isAllowed) throw new Error(foreseen.length ? agentRefusals.sequence : agentRefusals.action);
    this.approvedInputs.approve(input, channel.currentScreen, foreseen.length ? steps : [first, ...approved]);
    return { step: first, foreseenCount: foreseen.length };
  }
}
