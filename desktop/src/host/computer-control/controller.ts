import type { ComputerControl } from "../../../../src/ports/computer-control";
import type { AutomaticPermissionMode, ComputerAction } from "../../../../src/domain/computer-control/types";
import {
  computerControlEnabledKey,
  computerControlModeKey,
  computerControlSharingKey,
  isComputerControlSupported,
  isDesktopShared,
  readComputerControlMode,
} from "../../../../src/domain/computer-control/settings";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { AutomaticPermissions } from "./automatic-permissions";
import type { DesktopSession } from "../ports/session-port";
import { agentRefusals } from "./agent-notes";
import { ComputerControlSession, sessionTiming } from "./control-session";
import { openComputerHelper, type OpenComputerHelper } from "./helper-process";

const INPUT_ECHO_MS = 1500;

export class ComputerController {
  private holder?: { owner: SessionComputerControl; session: ComputerControlSession };
  private lastInputAt = -Infinity;

  constructor(
    readonly openHelper: OpenComputerHelper = openComputerHelper,
    readonly isSupported = () => isComputerControlSupported(process.platform, process.env),
    readonly timing = sessionTiming,
  ) {}

  attach(core: DesktopSession): ComputerControl {
    return new SessionComputerControl(core, this);
  }

  sessionOf(owner: SessionComputerControl) {
    return this.holder?.owner === owner ? this.holder.session : undefined;
  }

  hold(owner: SessionComputerControl, session: ComputerControlSession) {
    this.holder = { owner, session };
  }

  releaseFrom(owner: SessionComputerControl) {
    if (this.holder?.owner === owner) this.holder = undefined;
  }

  get currentAgentName() {
    return this.holder?.session.agentName;
  }

  noticeShown(id: string) {
    this.holder?.session.noticeShown(id);
  }

  answer(permissionId: string, allow: boolean, always = false, mode?: AutomaticPermissionMode) {
    const holder = this.holder;
    if (!holder?.session.isAwaiting(permissionId)) return;
    if (allow && mode && !holder.session.isAskingToStart) holder.session.enableAutomaticPermissions(mode);
    if (allow && always && !mode && holder.session.isAskingToStart) holder.owner.allowAlways();
    holder.owner.answer(permissionId, allow);
  }

  set(action: "pause" | "resume" | "stop" | "manual") {
    const session = this.holder?.session;
    if (action === "manual") session?.disableAutomaticPermissions();
    else if (action === "stop") session?.end(true);
    else if (action === "pause") session?.pause();
    else if (action === "resume") session?.resume();
  }

  async duringInput<Outcome>(send: () => Promise<Outcome>) {
    this.lastInputAt = Infinity;
    try {
      return await send();
    } finally {
      this.lastInputAt = performance.now();
    }
  }

  mayEchoInput() {
    return performance.now() - this.lastInputAt < INPUT_ECHO_MS;
  }
}

class SessionComputerControl implements ComputerControl {
  private readonly refusedTurns = new WeakSet<Promise<void>>();
  private turn?: Promise<void>;

  constructor(
    private readonly core: DesktopSession,
    private readonly controller: ComputerController,
  ) {
    core.on("change", this.endWithTurn);
  }

  canUse(actorId: string) {
    const { core } = this;
    const actor = core.actors.get(actorId);
    if (!actor || core.closing || !this.controller.isSupported()) return false;
    if (core.store.preference(computerControlEnabledKey) !== "1") return false;
    if (core.conversation.mode === "plan") return false;
    if (actor === core.main) return core.executionMode?.("principal") !== "isolated";
    return !!actor.task?.changeSet && !actor.task.isolated && !actor.task.sshDirectory;
  }

  async perform(actorId: string, action: ComputerAction) {
    const current = this.controller.sessionOf(this);
    if (current?.actorId === actorId) return current.perform(action);
    if (action.type === "release") return { released: true as const };
    const busyAgent = this.controller.currentAgentName;
    if (busyAgent) throw new Error(agentRefusals.busy(busyAgent));
    const turn = this.core.actor(actorId).busy;
    if (!turn || this.wasRefused(turn)) throw new Error(agentRefusals.stopped);
    this.turn = turn;
    const session = this.openSession(actorId);
    this.controller.hold(this, session);
    return session.perform(action);
  }

  state() {
    return this.controller.sessionOf(this)?.state();
  }

  allowAlways() {
    this.core.store.setPreference(computerControlModeKey, "auto");
  }

  answer(permissionId: string, allow: boolean) {
    this.core.answer(permissionId, { allow });
  }

  dispose() {
    this.core.off("change", this.endWithTurn);
    this.controller.sessionOf(this)?.end(false);
  }

  private wasRefused(turn: Promise<void>) {
    const principalTurn = this.core.main.busy;
    return this.refusedTurns.has(turn) || (!!principalTurn && this.refusedTurns.has(principalTurn));
  }

  private refuseUntilTurnsEnd() {
    for (const { busy } of this.core.actors.values()) if (busy) this.refusedTurns.add(busy);
  }

  private openSession(actorId: string) {
    const { core, controller } = this;
    const actor = core.actor(actorId);
    return new ComputerControlSession({
      actorId,
      agent: {
        agent: actor === core.main ? agentManifest(actor.engine).name : core.identity(actor).name,
        engine: actor.engine,
      },
      canStartWithNotice: () => this.canUse(actorId)
        && readComputerControlMode(core.store.preference(computerControlModeKey)) === "auto",
      sharesDesktop: isDesktopShared(core.store.preference(computerControlSharingKey)),
      openHelper: controller.openHelper,
      timing: controller.timing,
      automatic: new AutomaticPermissions(core),
      requestPermission: (request) => core.requestPermission(actorId, request),
      findPermission: (id) => core.permissions.find((permission) => permission.id === id),
      denyPermission: (id) => core.answer(id, { allow: false }),
      duringInput: (send) => controller.duringInput(send),
      changed: () => core.notify(),
      ended: (byPerson) => {
        controller.releaseFrom(this);
        if (byPerson) this.refuseUntilTurnsEnd();
        core.notify();
      },
    });
  }

  private readonly endWithTurn = () => {
    const session = this.controller.sessionOf(this);
    if (!session) return;
    const hasTurnEnded = this.core.actors.get(session.actorId)?.busy !== this.turn;
    if (hasTurnEnded || !this.canUse(session.actorId)) session.end(false);
  };
}

export const computerController = new ComputerController();
