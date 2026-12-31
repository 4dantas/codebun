import type { ComputerControlState } from "../../../../src/domain/computer-control/types";

import { SessionChannel } from "./session-channel";

export function describeSession(channel: SessionChannel): ComputerControlState {
  const { ports, phase, permissionId } = channel;
  const isPreviewed = !!permissionId || channel.activity === "point";
  return {
    phase,
    automaticPermissions: ports.automatic.status,
    ...ports.agent,
    avatarSeed: channel.avatarSeed,
    purpose: channel.purpose,
    noticeId: channel.notice?.id,
    activity: channel.activity,
    activityDetail: channel.activityDetail,
    screen: channel.currentScreen > 0 ? channel.currentScreen + 1 : undefined,
    isHeld: phase === "paused" && !!channel.hold,
    sharesDesktop: ports.sharesDesktop || undefined,
    isWaitingForPerson: channel.isWaitingForPerson || undefined,
    continuesAt: channel.continuesAt,
    preview: isPreviewed ? channel.preview : undefined,
    permission: permissionId ? ports.findPermission(permissionId) : undefined,
  };
}
