import { randomUUID } from "node:crypto";
import type { AutopilotState } from "../../../../../src/domain/autopilot/types";
import { type ApprovalText } from "../../computer-control/action-approval";
import { agentNotes } from "../../computer-control/agent-notes";
import { type ComputerHelper } from "../../computer-control/helper-process";
import { type ScreenVm } from "../screen-vm";
import { AutopilotApprovals } from "./action-approval";

import { AutopilotSessionPorts, Handover, SecretRequest } from "./screen-ports";
import { IdleTimer } from "./idle-timer";

export const turnEndedMessage = "The Autopiloto turn has ended.";

export class AutopilotScreenState {
  readonly lifetime = new AbortController();
  readonly approvals = new AutopilotApprovals();
  readonly avatarSeed = randomUUID();
  readonly startedAt: number;
  readonly idle: IdleTimer;
  vm?: ScreenVm;
  helper?: ComputerHelper;
  activity?: AutopilotState["activity"];
  activityDetail?: string;
  purpose: string;
  permissionId?: string;
  secretRequest?: SecretRequest;
  handover?: Handover;
  startNote?: string;
  isPersonControlling = false;
  isTurnRunning = true;
  turnNumber = 0;
  pauseHold?: ReturnType<typeof Promise.withResolvers<void>>;
  inputQueue: Promise<unknown> = Promise.resolve();
  pendingSteps = 0;
  screenRevision = 0;
  needsLook = true;
  returnNote?: string;

  constructor(readonly ports: AutopilotSessionPorts, purpose: string, expire: () => void) {
    this.startedAt = ports.clock.now();
    this.idle = new IdleTimer(ports, () => this.canIdle(), expire);
    this.purpose = purpose;
    this.startNote = ports.startNote;
  }

  get isStopped() { return this.lifetime.signal.aborted; }

  get phase(): AutopilotState["phase"] {
    if (!this.vm) return "starting";
    if (this.permissionId || this.secretRequest) return "asking";
    if (this.pauseHold || this.isPersonControlling) return "paused";
    return this.isTurnRunning ? "active" : "idle";
  }

  private canIdle() {
    if (!this.vm || this.isStopped) return false;
    const isWorking = !!this.pendingSteps && !this.isPersonControlling;
    return !isWorking && !this.pauseHold && !this.secretRequest;
  }

  cancelSecretRequest() {
    if (!this.secretRequest) return;
    this.secretRequest.cancellation.abort();
    this.secretRequest = undefined;
    this.ports.dismissSecretRequest();
  }

  releasePause() {
    const pause = this.pauseHold;
    this.pauseHold = undefined;
    pause?.resolve();
  }

  interruptAgent(returnNote: string = agentNotes.returned) {
    this.idle.cancel();
    this.ports.automatic.cancelEvaluation();
    this.screenRevision++;
    this.needsLook = true;
    this.returnNote = returnNote;
    this.approvals.reset();
    if (this.permissionId) this.ports.denyPermission(this.permissionId);
    this.ports.changed();
  }

  show(activity: AutopilotState["activity"], detail?: string) {
    this.activity = activity;
    this.activityDetail = detail;
    this.ports.changed();
  }

  private screenBlockedMessage() {
    return this.isPersonControlling
      ? "The person is controlling Autopiloto. Continue other work until they return control."
      : "Autopiloto is waiting for a private sign-in. Continue other work until it finishes.";
  }

  assertScreenAvailable() {
    this.lifetime.signal.throwIfAborted();
    if (this.isPersonControlling || this.secretRequest) throw new Error(this.screenBlockedMessage());
    if (!this.isTurnRunning) throw new Error(turnEndedMessage);
  }

  assertAgentControl(revision: number) {
    this.assertScreenAvailable();
    if (!this.isCurrent(revision) || this.pauseHold) throw new Error("Control changed. Take a new screenshot.");
  }

  isCurrent(revision: number) {
    return !this.isStopped && revision === this.screenRevision;
  }

  enqueueInput<Answer>(send: () => Promise<Answer>) {
    const sent = this.inputQueue.then(send);
    this.inputQueue = sent.catch(() => undefined);
    return sent;
  }

  async ask(activity: AutopilotState["activity"], prompt: ApprovalText, kind?: "handover") {
    this.assertScreenAvailable();
    const id = randomUUID();
    this.permissionId = `${this.ports.actorId}:${id}`;
    this.activity = activity;
    this.activityDetail = undefined;
    try {
      const answer = await this.ports.requestPermission({ id, ...prompt, ...(kind ? { kind } : {}) });
      this.lifetime.signal.throwIfAborted();
      return answer.allow;
    } finally {
      this.permissionId = undefined;
      this.ports.changed();
    }
  }
}
