import { isLocalPage, refuseSecretTyping } from "../../../../../src/domain/autopilot/critical-actions";
import { findCriticalReason, rememberTyping } from "../../../../../src/domain/computer-control/critical-actions";
import type { ComputerInput, ForeseenInput } from "../../../../../src/domain/computer-control/types";
import type { GuestPage } from "../../../contracts/autopilot-channel";
import { describeInput, describeSequence, type ApprovalText } from "../../computer-control/action-approval";
import { agentRefusals } from "../../computer-control/agent-notes";
import { ApprovedInputs, type InputApproval } from "../../computer-control/approved-inputs";
import type { AutomaticPermissions } from "../../computer-control/automatic-permissions";

interface ApprovalPorts {
  automatic: AutomaticPermissions;
  readPage(): Promise<GuestPage>;
  ask(prompt: ApprovalText): Promise<boolean>;
  isCurrent(): boolean;
}

function findAffectedSites(page: GuestPage) {
  const listSites = (origins: string[]) => [...new Set(origins.filter((origin) => !isLocalPage(origin)))].sort().join(", ");
  return listSites(page.visibleOrigins) || listSites(page.embeddedOrigins) || undefined;
}

export class AutopilotApprovals {
  private inputs = new ApprovedInputs();
  private typedText = "";
  private lastSites?: string;

  reset(isNewTurn = false) {
    if (isNewTurn) this.inputs = new ApprovedInputs();
    else this.inputs.clearSequence();
    this.typedText = "";
    this.lastSites = undefined;
  }

  assertNoSecrets(input: ComputerInput, next: ForeseenInput[]) {
    refuseSecretTyping(input, next, this.typedText);
  }

  async confirm(input: ComputerInput, next: ForeseenInput[], ports: ApprovalPorts): Promise<InputApproval | undefined> {
    this.inputs.assertAllowed(input);
    this.assertNoSecrets(input, next);
    const sites = findAffectedSites(await ports.readPage());
    if (sites !== this.lastSites) this.inputs.clearSequence();
    this.lastSites = sites;
    if (!ports.isCurrent() || !sites) return;
    const reason = findCriticalReason(input, this.typedText);
    if (!reason) return;
    return this.approveCritical({ input, reason }, next, { sites, ports });
  }

  private async approveCritical(
    first: Parameters<ApprovedInputs["foresee"]>[0],
    next: ForeseenInput[],
    { sites, ports }: { sites: string; ports: ApprovalPorts },
  ): Promise<InputApproval | undefined> {
    const { input, reason } = first;
    const foreseen = this.inputs.foresee(first, next, this.typedText);
    const approved = this.inputs.approvedStepsFor(input, sites);
    const covering = this.inputs.findApproved(approved, first);
    if (covering && foreseen.every((step) => this.inputs.findApproved(approved, step)))
      return { step: covering, foreseenCount: 0 };
    const steps = [first, ...foreseen];
    const prompt = foreseen.length ? describeSequence(input, steps, false) : describeInput(input, reason);
    const isAutomatic = !!ports.automatic.status && await ports.automatic.allows(input, sites, foreseen.length);
    if (!ports.isCurrent()) return;
    const allows = isAutomatic || await ports.ask({ ...prompt, operation: { ...prompt.operation, scope: sites } });
    if (!ports.isCurrent()) return;
    if (!allows) {
      this.inputs.refuse(steps);
      throw new Error(foreseen.length ? agentRefusals.sequence : agentRefusals.action);
    }
    if (findAffectedSites(await ports.readPage()) !== sites)
      throw new Error("The website changed while permission was pending. Look at the screen again.");
    if (!ports.isCurrent()) return;
    if (isAutomatic) return { step: first, foreseenCount: 0, isAutomatic };
    this.inputs.approve(input, sites, foreseen.length ? steps : [first, ...approved]);
    return { step: first, foreseenCount: foreseen.length };
  }

  remember(input: ComputerInput, approval?: InputApproval) {
    if (approval) this.inputs.spend(approval.step);
    this.typedText = rememberTyping(this.typedText, input);
  }
}
