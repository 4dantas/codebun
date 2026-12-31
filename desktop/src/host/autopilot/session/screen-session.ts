import type { AutopilotAction, AutopilotState } from "../../../../../src/domain/autopilot/types";
import type { AutomaticPermissionMode } from "../../../../../src/domain/computer-control/types";
import type { AutopilotOutcome, AutopilotSecretField } from "../../../../../src/ports/autopilot";
import type { AutopilotControl, PersonInput } from "../../../contracts/autopilot";
import { requestInput } from "../../computer-control/control-session";
import { untilStopped } from "./clock";
import { AutopilotFrames } from "./frames";

import { AutopilotSessionPorts } from "./screen-ports";
import { turnEndedMessage, AutopilotScreenState } from "./screen-state";
import { describeScreen } from "./screen-status";
import { MemoryWatch } from "./memory-watch";
import { startScreen } from "./screen-start";
import { endTurn, applyControl } from "./screen-controls";
import { performScreenStep } from "./screen-actions";
import { prepareSecretEntry } from "./secret-entry";

export type { AutopilotSessionPorts } from "./screen-ports";

export const stoppedMessage = "The person stopped Autopiloto. Continue this turn without the screen.";

export class AutopilotSession {
  private readonly screen: AutopilotScreenState;
  private readonly frames: AutopilotFrames;
  private readonly memory: MemoryWatch;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private stepQueue: Promise<unknown> = Promise.resolve();

  constructor(ports: AutopilotSessionPorts, purpose: string) {
    this.screen = new AutopilotScreenState(ports, purpose, () => this.stopInBackground());
    this.frames = new AutopilotFrames(ports.clock);
    this.memory = new MemoryWatch(this.screen, () => this.stopInBackground());
  }

  get loginProfileId() { return this.screen.ports.loginProfileId; }
  get isStopped() { return this.screen.isStopped; }
  get isPausedByPerson() { return !!this.screen.pauseHold; }
  get isIdle() { return !this.isStopped && this.screen.phase === "idle" && this.screen.pendingSteps === 0; }
  get lastUse() { return this.screen.idle.lastUsedAt; }

  state(): AutopilotState | undefined {
    if (this.isStopped) return;
    return describeScreen(this.screen);
  }

  isAwaiting(permissionId: string) {
    return !this.isStopped && this.screen.permissionId === permissionId && !!this.screen.ports.findPermission(permissionId);
  }

  enableAutomaticPermissions(mode: AutomaticPermissionMode) {
    if (!this.screen.handover && !this.screen.secretRequest) this.screen.ports.automatic.enable(mode);
  }

  readFrame(after?: number) {
    return this.frames.read(this.screen.vm, after);
  }

  setTurn(isRunning: boolean) {
    const { screen } = this;
    if (screen.isTurnRunning === isRunning || this.isStopped) return;
    screen.isTurnRunning = isRunning;
    if (!isRunning) endTurn(screen);
    screen.ports.changed();
  }

  async perform(action: AutopilotAction): Promise<AutopilotOutcome> {
    const { screen } = this;
    screen.lifetime.signal.throwIfAborted();
    if (action.type === "release") return this.stop().then(() => ({ released: true }));
    screen.assertScreenAvailable();
    const arrivedDuringStep = screen.pendingSteps++ > 0;
    const turnNumber = screen.turnNumber;
    screen.idle.cancel();
    this.starting ??= startScreen(screen, {
      memory: this.memory,
      stopInBackground: (reason) => this.stopInBackground(reason),
    });
    const step = this.stepQueue.then(async () => {
      await this.starting;
      if (turnNumber !== screen.turnNumber) throw new Error(turnEndedMessage);
      return performScreenStep(screen, action, arrivedDuringStep);
    }).finally(() => {
      screen.pendingSteps--;
      screen.idle.schedule();
    });
    this.stepQueue = step.catch(() => undefined);
    return untilStopped(screen.lifetime.signal, step);
  }

  stop(reason: unknown = new Error("The Autopiloto screen closed.")): Promise<void> {
    if (this.stopping) return this.stopping;
    const { screen } = this;
    this.stopping = Promise.resolve().then(async () => {
      await this.starting?.catch(() => undefined);
      try {
        await screen.vm?.stop();
      } catch (failure) {
        this.stopping = undefined;
        throw failure;
      }
      screen.ports.ended();
    });
    this.releaseScreen(reason);
    return this.stopping;
  }

  private releaseScreen(reason: unknown) {
    const { screen } = this;
    screen.ports.automatic.disable();
    screen.lifetime.abort(reason);
    this.frames.close();
    screen.idle.cancel();
    this.memory.cancel();
    screen.releasePause();
    screen.helper?.kill();
    if (screen.permissionId) screen.ports.denyPermission(screen.permissionId);
    screen.cancelSecretRequest();
    screen.ports.changed();
  }

  private stopInBackground(reason?: unknown) {
    void this.stop(reason).catch((failure) => console.error("Autopiloto shutdown:", failure));
  }

  setControl(action: Exclude<AutopilotControl, "stop">) {
    applyControl(this.screen, action);
  }

  sendPersonInput(input: PersonInput) {
    const { screen } = this;
    if (!screen.isPersonControlling || this.isStopped) return;
    screen.idle.renew();
    const revision = screen.screenRevision;
    const personInput = { ...input, purpose: "", target: "", critical: false };
    return screen.enqueueInput(async () => {
      if (!screen.isPersonControlling || !screen.isCurrent(revision)) return;
      await screen.helper!.request(requestInput(personInput, "nothing", false));
    });
  }

  prepareSecret(field: AutopilotSecretField) {
    return prepareSecretEntry(this.screen, field);
  }
}
