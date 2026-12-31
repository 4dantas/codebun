import type { AutopilotState, AutopilotWait } from "../../../../../src/domain/autopilot/types";

import { AutopilotScreenState } from "./screen-state";

function waitedFor(screen: AutopilotScreenState): AutopilotWait | undefined {
  if (screen.permissionId) return screen.handover ? "handover" : "permission";
  if (screen.secretRequest && !screen.secretRequest.filling) return "secret";
}

function describeRequests(screen: AutopilotScreenState) {
  return {
    waitsFor: waitedFor(screen),
    handoverRequest: screen.handover?.wasAccepted ? screen.handover.request : undefined,
    permission: screen.permissionId ? screen.ports.findPermission(screen.permissionId) : undefined,
  };
}

function describeActivity(screen: AutopilotScreenState) {
  return screen.secretRequest
    ? { activity: "secret" as const, activityDetail: undefined }
    : { activity: screen.activity, activityDetail: screen.activityDetail };
}

export function describeScreen(screen: AutopilotScreenState): AutopilotState {
  const { ports } = screen;
  return {
    ...ports.agent,
    id: ports.screenId,
    conversationId: ports.conversationId,
    actorId: ports.actorId,
    screenName: ports.screenName,
    phase: screen.phase,
    automaticPermissions: ports.automatic.status,
    controlledBy: screen.isPersonControlling ? "person" : "agent",
    avatarSeed: screen.avatarSeed,
    purpose: screen.purpose,
    ...describeRequests(screen),
    ...describeActivity(screen),
    startedAt: screen.startedAt,
    stopsAt: screen.idle.stopsAt,
    memoryLimitMiB: ports.settings.memoryLimitMiB,
  };
}
