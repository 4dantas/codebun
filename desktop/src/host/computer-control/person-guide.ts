import type { GuidePoint } from "../../../../src/domain/computer-control/types";
import type { ComputerActionOutcome } from "../../../../src/ports/computer-control";
import { agentNotes } from "./agent-notes";

import { pointerPreview } from "./input-request";
import { SessionChannel } from "./session-channel";
import { SessionParts } from "./session-parts";

export async function guidePerson(
  { channel, handover, watcher }: SessionParts,
  point: GuidePoint,
): Promise<ComputerActionOutcome> {
  const personAction = waitForPerson(channel);
  try {
    await channel.request({ command: "point", x: point.x, y: point.y });
  } catch (failure) {
    channel.reportPersonActed?.();
    throw failure;
  }
  channel.preview = pointerPreview(point, channel.screens[channel.currentScreen]);
  channel.show("point", point.target);
  const hasActed = await personAction;
  if (hasActed && channel.ports.sharesDesktop && channel.phase !== "paused")
    await handover.takeBackControl(channel.ports.timing.idleBeforeReturnMs);
  return watcher.look(hasActed ? agentNotes.personActed : agentNotes.personWaiting);
}

async function waitForPerson(channel: SessionChannel) {
  const action = Promise.withResolvers<boolean>();
  channel.reportPersonActed = () => action.resolve(true);
  const timer = setTimeout(() => action.resolve(false), channel.ports.timing.guideWaitMs);
  try {
    return await action.promise;
  } finally {
    clearTimeout(timer);
    channel.reportPersonActed = undefined;
  }
}
