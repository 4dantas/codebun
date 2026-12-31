import { setTimeout as delay } from "node:timers/promises";
import type { AutomaticPermissionMode, ComputerAction, ComputerControlState } from "../../../../src/domain/computer-control/types";
import type { ComputerActionOutcome } from "../../../../src/ports/computer-control";
import { agentNotes } from "./agent-notes";

import { SessionPorts } from "./session-ports";
import { SessionChannel } from "./session-channel";
import { ControlHandover } from "./control-handover";
import { ScreenWatcher } from "./screen-watcher";
import { SessionParts } from "./session-parts";
import { activateSession } from "./session-activation";
import { guidePerson } from "./person-guide";
import { InputDelivery } from "./input-delivery";
import { describeSession } from "./session-status";

export { requestInput } from "./input-request";
export { sessionTiming, type SessionPorts } from "./session-ports";

export const SCREEN_SETTLE_MS = 300;
const MILLISECONDS_PER_SECOND = 1000;

type OngoingAction = Exclude<ComputerAction, { type: "release" }>;

export class ComputerControlSession {
  private readonly channel: SessionChannel;
  private readonly handover: ControlHandover;
  private readonly watcher: ScreenWatcher;
  private readonly delivery: InputDelivery;
  private lastAction: Promise<unknown> = Promise.resolve();
  private unfinishedSteps = 0;

  constructor(private readonly ports: SessionPorts) {
    this.channel = new SessionChannel(ports);
    this.handover = new ControlHandover(this.channel);
    this.watcher = new ScreenWatcher(this.channel, this.handover);
    this.delivery = new InputDelivery(this.parts);
  }

  private get parts(): SessionParts {
    return { channel: this.channel, handover: this.handover, watcher: this.watcher };
  }

  get actorId() {
    return this.ports.actorId;
  }

  get agentName() {
    return this.ports.agent.agent;
  }

  state(): ComputerControlState {
    return describeSession(this.channel);
  }

  perform(action: ComputerAction): Promise<ComputerActionOutcome> {
    const hasArrivedDuringAnotherStep = this.unfinishedSteps++ > 0;
    const outcome = this.lastAction
      .then(() => this.performStep(action, hasArrivedDuringAnotherStep))
      .finally(() => this.unfinishedSteps--);
    this.lastAction = outcome.catch(() => undefined);
    return outcome;
  }

  isAwaiting(permissionId: string) {
    return this.channel.permissionId === permissionId && !!this.ports.findPermission(permissionId);
  }

  enableAutomaticPermissions(mode: AutomaticPermissionMode) {
    this.ports.automatic.enable(mode);
  }

  disableAutomaticPermissions() {
    this.ports.automatic.disable();
    this.ports.changed();
  }

  get isAskingToStart() {
    return !!this.channel.permissionId && this.channel.activity === "activation";
  }

  noticeShown(id: string) {
    if (!this.channel.notice?.presented(id)) return;
    this.channel.continuesAt = Date.now() + this.ports.timing.visibleMs;
    this.ports.changed();
  }

  pause() {
    const { phase, hold } = this.channel;
    if ((phase !== "active" && phase !== "paused") || hold) return;
    this.delivery.forgetApprovedSequence();
    this.channel.hold = Promise.withResolvers<void>();
    this.handover.setPhase("paused");
    this.handover.pauseHelper();
  }

  resume() {
    const hold = this.channel.hold;
    this.channel.hold = undefined;
    hold?.resolve();
    if (hold) this.ports.changed();
  }

  end(byPerson: boolean, reason?: string) {
    this.channel.end(byPerson, reason);
  }

  private async performStep(action: ComputerAction, hasArrivedDuringAnotherStep: boolean): Promise<ComputerActionOutcome> {
    const { channel } = this;
    channel.assertOpen();
    if (action.type === "release") {
      this.end(channel.phase === "paused" && !!channel.hold);
      return { released: true };
    }
    if (hasArrivedDuringAnotherStep) channel.reasonToLookFirst ??= agentNotes.lookFirst;
    if ("purpose" in action) channel.purpose = action.purpose;
    if (channel.phase === "paused") return this.watcher.look();
    if (!channel.helper) await activateSession(this.parts);
    return this.performOnScreen(action);
  }

  private async performOnScreen(action: OngoingAction): Promise<ComputerActionOutcome> {
    if (action.type === "wait") {
      this.channel.show("wait");
      await delay(action.seconds * MILLISECONDS_PER_SECOND);
    }
    if (action.type === "screenshot") return this.watcher.lookAt(action.screen);
    if (action.type === "wait" || this.channel.reasonToLookFirst) return this.watcher.look();
    if (action.type === "point") return guidePerson(this.parts, action);
    const { next, ...requested } = action;
    return this.delivery.deliver(requested, next);
  }
}
