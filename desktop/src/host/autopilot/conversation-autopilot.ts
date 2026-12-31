import type { Actor } from "../../../../src/application/actor";
import { autopilotEnabledKey } from "../../../../src/domain/autopilot/settings";
import type { AutopilotAction } from "../../../../src/domain/autopilot/types";
import { t } from "../../../../src/i18n/core";
import type { Autopilot, AutopilotSecretField } from "../../../../src/ports/autopilot";
import type { DesktopSession } from "../ports/session-port";
import { stoppedMessage } from "./session/screen-session";
import { type HeldScreen, AutopilotController } from "./controller";

export function currentTurn(actor?: Actor): object | undefined {
  return actor?.busy && (actor.queuedTurn ?? actor.busy);
}

function worksInLocalWorktree({ task }: Actor) {
  if (!task?.editing || !task.changeSet) return false;
  return !task.isolated && !task.sshDirectory;
}

export class ConversationAutopilot implements Autopilot {
  private readonly refusedTurns = new WeakSet<object>();
  private readonly stopWatchingSetup: () => void;
  private isDisposed = false;

  constructor(
    private readonly core: DesktopSession,
    private readonly directory: string,
    private readonly controller: AutopilotController,
  ) {
    core.on("change", this.followTurn);
    this.stopWatchingSetup = controller.onSetupChange(() => core.notify());
  }

  canUse(actorId: string) {
    const { core } = this;
    const actor = core.actors.get(actorId);
    if (!actor || !this.isEligible(actor) || !this.isFeatureReady()) return false;
    if (actor === core.main) return core.executionMode?.("principal") !== "isolated";
    return worksInLocalWorktree(actor);
  }

  private isEligible(actor: Actor) {
    const { core } = this;
    const isSideActor = actor === core.attendant || !!actor.sideQuestion;
    return !isSideActor && !this.isDisposed && !core.closing;
  }

  private isFeatureReady() {
    const { core } = this;
    if (core.conversation.mode === "plan" || core.store.preference(autopilotEnabledKey) !== "1") return false;
    return this.controller.setup().status === "ready";
  }

  async perform(actorId: string, action: AutopilotAction, screenName?: string) {
    if (!this.canUse(actorId)) throw new Error(t("autopilot.unavailable"));
    const held = this.controller.find(this, actorId, screenName);
    if (action.type === "release") {
      if (held?.screen.isPausedByPerson) this.refuseNewScreens(actorId);
      await held?.screen.stop();
      return { released: true as const };
    }
    const actor = this.core.actor(actorId);
    const turn = currentTurn(actor);
    if (!turn) throw new Error(stoppedMessage);
    if (held && !held.screen.isStopped) {
      held.turn = turn;
      held.screen.setTurn(true);
      return held.screen.perform(action);
    }
    return this.controller.open(this, {
      core: this.core, actor, screenName, directory: this.directory, action, turn,
    });
  }

  assertCanOpen(actorId: string, turn: object) {
    if (!this.canUse(actorId)) throw new Error(t("autopilot.unavailable"));
    if (currentTurn(this.core.actors.get(actorId)) !== turn || this.wasRefused(turn)) throw new Error(stoppedMessage);
  }

  async prepareSecret(actorId: string, field: AutopilotSecretField, screenName?: string) {
    const held = this.controller.find(this, actorId, screenName);
    if (!held || !this.canUse(actorId) || !this.core.actors.get(actorId)?.busy)
      throw new Error(t("autopilot.unavailable"));
    return held.screen.prepareSecret(field);
  }

  states() {
    return this.controller.screensOf(this).flatMap(({ screen }) => screen.state() ?? []);
  }

  answer(permissionId: string, allow: boolean) {
    this.core.answer(permissionId, { allow });
  }

  refuseNewScreens(actorId: string) {
    const turn = currentTurn(this.core.actors.get(actorId));
    if (turn) this.refusedTurns.add(turn);
  }

  async dispose() {
    this.isDisposed = true;
    this.core.off("change", this.followTurn);
    this.stopWatchingSetup();
    await Promise.all(this.controller.screensOf(this).map(({ screen }) => screen.stop()));
  }

  private wasRefused(turn: object) {
    const principalTurn = currentTurn(this.core.main);
    return this.refusedTurns.has(turn) || (!!principalTurn && this.refusedTurns.has(principalTurn));
  }

  private readonly followTurn = () => {
    for (const held of this.controller.screensOf(this)) this.followScreenTurn(held);
  };

  private followScreenTurn(held: HeldScreen) {
    const { screen, actorId } = held;
    if (screen.isStopped) return;
    if (!this.canUse(actorId)) {
      void screen.stop().catch(() => undefined);
      return;
    }
    const turn = currentTurn(this.core.actors.get(actorId));
    if (turn === held.turn) return;
    held.turn = turn;
    screen.setTurn(false);
  }
}
