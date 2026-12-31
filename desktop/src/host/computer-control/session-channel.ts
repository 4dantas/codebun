import { randomUUID } from "node:crypto";
import type { ComputerControlState, PointerPreview } from "../../../../src/domain/computer-control/types";
import type { ComputerHelperRequest, ComputerScreen } from "../../contracts/computer-control";
import { type ApprovalText } from "./action-approval";
import { agentNotes, agentRefusals } from "./agent-notes";
import { StartNotice } from "./start-notice";
import { ComputerHelperFailure, type ComputerHelper } from "./helper-process";

import { SessionPorts } from "./session-ports";

export class SessionChannel {
  readonly avatarSeed = randomUUID();
  phase: ComputerControlState["phase"] = "starting";
  helper?: ComputerHelper;
  purpose = "";
  screens: ComputerScreen[] = [];
  currentScreen = 0;
  activity: ComputerControlState["activity"] = "screenshot";
  activityDetail?: string;
  continuesAt?: number;
  isWaitingForPerson = false;
  preview?: PointerPreview;
  permissionId?: string;
  notice?: StartNotice;
  reasonToLookFirst?: string = agentNotes.lookFirst;
  hold?: ReturnType<typeof Promise.withResolvers<void>>;
  reportPersonActed?: () => void;
  closedReason?: string;

  constructor(readonly ports: SessionPorts) {}

  show(activity: ComputerControlState["activity"], detail?: string) {
    this.activity = activity;
    this.activityDetail = detail;
    this.ports.changed();
  }

  assertOpen() {
    if (this.closedReason) throw new Error(this.closedReason);
  }

  end(byPerson: boolean, reason: string = agentRefusals.stopped) {
    if (this.closedReason) return;
    this.closedReason = reason;
    this.ports.automatic.disable();
    this.notice?.cancel();
    this.helper?.kill();
    this.hold?.resolve();
    this.reportPersonActed?.();
    if (this.permissionId) this.ports.denyPermission(this.permissionId);
    this.ports.ended(byPerson);
  }

  async ask(text: ApprovalText) {
    this.assertOpen();
    const id = randomUUID();
    this.permissionId = `${this.ports.actorId}:${id}`;
    this.phase = "asking";
    const answer = await this.ports.requestPermission({ id, ...text });
    this.permissionId = undefined;
    this.assertOpen();
    return answer.allow;
  }

  async request(request: ComputerHelperRequest) {
    try {
      this.assertOpen();
      const reply = await this.helper!.request(request);
      this.assertOpen();
      return reply;
    } catch (failure) {
      this.assertOpen();
      if (!(failure instanceof ComputerHelperFailure)) throw failure;
      if (failure.code === "unavailable") {
        this.end(false, agentRefusals.lostScreens(failure.message));
        this.assertOpen();
      }
      if (failure.code !== "closed") throw failure;
      this.end(true);
      throw new Error(agentRefusals.stopped);
    }
  }
}
