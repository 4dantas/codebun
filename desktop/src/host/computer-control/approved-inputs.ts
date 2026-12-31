import { findCriticalReason, rememberTyping } from "../../../../src/domain/computer-control/critical-actions";
import type { ComputerInput, ForeseenInput } from "../../../../src/domain/computer-control/types";
import { actionSignature, type CriticalStep } from "./action-approval";
import { agentRefusals } from "./agent-notes";

export interface InputApproval {
  step: CriticalStep;
  foreseenCount: number;
  isAutomatic?: boolean;
}

export class ApprovedInputs {
  private sequence?: { context?: string; scope: string | number; steps: CriticalStep[] };
  private readonly refused = new Set<string>();

  clearSequence() {
    this.sequence = undefined;
  }

  assertAllowed(input: ComputerInput | ForeseenInput) {
    if (this.refused.has(actionSignature(input))) throw new Error(agentRefusals.action);
  }

  foresee(first: CriticalStep & { input: ComputerInput }, next: ForeseenInput[], earlierTyping: string): CriticalStep[] {
    let typedText = first.reason === "secret" ? "" : rememberTyping(earlierTyping, first.input);
    return next.map((foreseen) => {
      this.assertAllowed(foreseen);
      const intended = { ...foreseen, purpose: first.input.purpose, critical: true };
      const reason = findCriticalReason(intended, typedText)!;
      typedText = reason === "secret" ? "" : rememberTyping(typedText, intended);
      return { input: foreseen, reason };
    });
  }

  approvedStepsFor(input: ComputerInput, scope: string | number) {
    const sequence = this.sequence;
    return sequence?.context === input.context && sequence?.scope === scope ? sequence!.steps : [];
  }

  findApproved(approved: CriticalStep[], { input, reason }: CriticalStep) {
    const signature = actionSignature(input);
    return approved.find((step) => actionSignature(step.input) === signature
      && (step.reason === reason || reason === "declared" || reason === "wording"));
  }

  refuse(steps: CriticalStep[]) {
    this.clearSequence();
    for (const step of steps) this.refused.add(actionSignature(step.input));
  }

  approve(input: ComputerInput, scope: string | number, steps: CriticalStep[]) {
    this.sequence = { context: input.context, scope, steps };
  }

  spend(step: CriticalStep) {
    const steps = this.sequence?.steps;
    const position = steps?.indexOf(step) ?? -1;
    if (position >= 0) steps!.splice(position, 1);
  }
}
