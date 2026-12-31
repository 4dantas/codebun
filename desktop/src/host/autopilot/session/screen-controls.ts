import type { AutopilotControl } from "../../../contracts/autopilot";

import { AutopilotScreenState } from "./screen-state";

export function endTurn(screen: AutopilotScreenState) {
  screen.ports.automatic.cancelEvaluation();
  screen.turnNumber++;
  screen.approvals.reset(true);
  screen.screenRevision++;
  const secret = screen.secretRequest;
  if (secret) {
    secret.cancellation.abort();
    if (!secret.filling) screen.cancelSecretRequest();
  }
  if (screen.permissionId) screen.ports.denyPermission(screen.permissionId);
  screen.releasePause();
  screen.handover?.returned.resolve();
  if (screen.idle.stopsAt === undefined) screen.idle.schedule();
}

export function applyControl(screen: AutopilotScreenState, action: Exclude<AutopilotControl, "stop">) {
  if (screen.isStopped) return;
  switch (action) {
    case "manual":
      screen.ports.automatic.disable();
      return screen.ports.changed();
    case "pause":
      return pauseAgent(screen);
    case "takeControl":
      return takeControl(screen);
    case "resume":
      screen.releasePause();
      return settleControl(screen);
    case "returnControl":
      return returnControl(screen);
  }
}

function settleControl(screen: AutopilotScreenState) {
  screen.idle.schedule();
  screen.ports.changed();
}

function pauseAgent(screen: AutopilotScreenState) {
  const isAsking = !!screen.permissionId || !!screen.secretRequest;
  if (!screen.isTurnRunning || screen.pauseHold || !screen.vm || isAsking) return;
  screen.pauseHold = Promise.withResolvers<void>();
  screen.interruptAgent();
}

function takeControl(screen: AutopilotScreenState) {
  if (screen.isPersonControlling || !screen.vm || screen.secretRequest?.filling) return;
  screen.cancelSecretRequest();
  screen.isPersonControlling = true;
  if (screen.handover) screen.handover.wasAccepted = true;
  screen.interruptAgent();
  screen.idle.schedule();
}

function returnControl(screen: AutopilotScreenState) {
  if (!screen.isPersonControlling) return;
  screen.isPersonControlling = false;
  screen.handover?.returned.resolve();
  settleControl(screen);
}
