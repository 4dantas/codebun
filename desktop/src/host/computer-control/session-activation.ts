import { describeActivation } from "./action-approval";
import { agentRefusals } from "./agent-notes";
import { StartNotice } from "./start-notice";

import { SessionChannel } from "./session-channel";
import { ControlHandover } from "./control-handover";
import { SessionParts } from "./session-parts";

export async function activateSession({ channel, handover }: SessionParts) {
  channel.activity = "activation";
  if (channel.ports.canStartWithNotice()) {
    await announceStart(channel, handover);
  } else if (!(await channel.ask(describeActivation(channel.purpose)))) {
    channel.end(true);
    throw new Error(agentRefusals.activation);
  }
  await handover.takeBackControl();
  channel.assertOpen();
}

async function announceStart(channel: SessionChannel, handover: ControlHandover) {
  const notice = new StartNotice(channel.ports.timing);
  channel.notice = notice;
  handover.setPhase("starting");
  const ready = await notice.ready;
  channel.notice = undefined;
  channel.continuesAt = undefined;
  channel.assertOpen();
  if (!ready) {
    channel.end(false);
    throw new Error(agentRefusals.missingNotice);
  }
  if (!channel.ports.canStartWithNotice()) {
    channel.end(true);
    throw new Error(agentRefusals.stopped);
  }
}
