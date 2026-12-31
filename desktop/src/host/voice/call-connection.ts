import { modelsKey } from "../../../../src/application/models";
import { errorMessage } from "../../../../src/domain/types";
import { randomPhrasing } from "../../../../src/i18n/core";
import { createReply } from "./call-replies";
import { callTimings, type Call, type CallRoom } from "./call-state";
import { waitForToneOrCut } from "./voice-ports";

export interface Connection {
  call: Call;
  effort?: string;
  previousCallClosing: Promise<unknown>;
}

export async function connectCall(room: CallRoom, connection: Connection) {
  const { call } = connection;
  const ring = (call.activeTone = room.engine.tone("ring", true));
  call.microphone = room.engine.startDictation({ hold: true });
  call.microphone.catch(() => {});
  room.engine.warmSpeech(true);
  try {
    if (!(await openAttendant(room, connection))) return;
  } catch (error) {
    if (call !== room.call) return;
    room.host.toast("error", errorMessage(error));
    return void room.endCall();
  }
  ring.stop();
  if (!(await playAnswer(room, call, ring))) return;
  call.activeTone = undefined;
  call.answeredAt = Date.now();
  call.core.on("callNotice", call.onCallNotice);
  room.silenceCall(call);
  createReply(room, call).finish(randomPhrasing("call.greeting"), null);
}

async function playAnswer(room: CallRoom, call: Call, ring: NonNullable<Call["activeTone"]>) {
  await waitForToneOrCut(ring, callTimings.ringWait);
  if (call !== room.call) return false;
  await waitForToneOrCut(
    (call.activeTone = room.engine.tone("answer")),
    callTimings.answerWait,
  );
  return call === room.call;
}

async function openAttendant(room: CallRoom, { call, effort, previousCallClosing }: Connection) {
  const { core } = call;
  await previousCallClosing;
  if (call !== room.call) return false;
  const actor = await core.openCall(
    { ...call.agent, effort },
    false,
    call.task?.id,
  );
  if (call !== room.call) return false;
  call.actorId = actor.id;
  const { modelOptions, selectedModel } = actor.session!.capabilities;
  if (modelOptions)
    core.store.setPreference(
      modelsKey(actor.engine),
      JSON.stringify(modelOptions),
    );
  call.agent = {
    engine: actor.engine,
    model: selectedModel || call.agent.model,
  };
  return true;
}
