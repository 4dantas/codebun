import { callAcknowledgment } from "../../../../src/adapters/voice/voice-acknowledgment";
import { voiceSetting } from "../../../../src/adapters/voice/voice";
import { errorMessage } from "../../../../src/domain/types";
import type { Locale } from "../../../../src/i18n";
import { textIn } from "../../../../src/i18n/core";
import { CallReply } from "./call-reply";
import { callTimings, callTranscriptRows, type Call, type CallRoom } from "./call-state";

const spokenCharacterLimits = { normal: 900, short: 200 };

export function hearPieces(room: CallRoom, call: Call, { pieces, preview = "" }: { pieces: string[]; preview?: string }) {
  call.heardPieces = pieces;
  const hearing = [...pieces, preview].filter(Boolean).join(" ");
  if (hearing === (call.hearing ?? "")) return;
  call.hearing = hearing;
  room.host.hearing(hearing);
  if (hearing && isAwaitingSpeech(call)) prepareHeardAcknowledgment(room, call, hearing);
}

function isAwaitingSpeech(call: Call) {
  return !call.reply && !!call.microphone && call.state === "listening";
}

function prepareHeardAcknowledgment(room: CallRoom, call: Call, hearing: string) {
  const phrase = callAcknowledgment(hearing, room.spokenLanguageCode(), call.lastAcknowledgment);
  if (!phrase) return;
  createReply(room, call).prepareAcknowledgment(phrase, () => {
    call.lastAcknowledgment = phrase;
  });
}

export function takeTurn(room: CallRoom, call: Call, transcribedSpeech: string) {
  call.state = "thinking";
  const reply = call.reply ?? createReply(room, call, transcribedSpeech ? undefined : 1);
  announceThinking(room, call, { reply, transcribedSpeech });
  room.host.changed();
  if (transcribedSpeech) reply.observe(call.core);
  requestAnswer(room, call, { reply, transcribedSpeech });
}

interface Turn {
  reply: CallReply;
  transcribedSpeech: string;
}

function announceThinking(room: CallRoom, call: Call, { reply, transcribedSpeech }: Turn) {
  const acknowledgment = callAcknowledgment(
    transcribedSpeech,
    room.spokenLanguageCode(),
    call.lastAcknowledgment,
    reply.preparedAcknowledgment,
  );
  if (!acknowledgment) {
    reply.clearAcknowledgment();
    room.tones.startThinking(call);
    return;
  }
  room.tones.stopThinking(call);
  room.tones.startThinking(call, callTimings.thinkEvery);
  reply.scheduleAcknowledgment(acknowledgment, callTimings.acknowledgeAfter, () => {
    call.lastAcknowledgment = acknowledgment;
  });
}

function requestAnswer(room: CallRoom, call: Call, { reply, transcribedSpeech }: Turn) {
  const generation = room.generation;
  const isCurrentStep = () =>
    generation === room.generation && call === room.call;
  room.runReportingErrors(async () => {
    try {
      const { answer, shouldEndCall } = await call.core.callTurn(transcribedSpeech);
      if (!isCurrentStep()) return;
      reply.finish(answer, findSpeechRowId(call, answer), shouldEndCall);
    } catch (error) {
      if (!isCurrentStep()) return;
      room.host.toast("error", errorMessage(error));
      await room.endCall();
    }
  });
}

export function sayGoodbye(room: CallRoom, call: Call, { utterance, language }: { utterance: string; language: Locale }) {
  const farewell = textIn(language, "call.farewell");
  const attendant = call.core.attendant;
  if (attendant) {
    call.core.log(attendant, utterance, "user");
    call.core.log(attendant, farewell, "assistant");
  }
  createReply(room, call).finish(farewell, findSpeechRowId(call, farewell), true);
}

function findSpeechRowId(call: Call, answer: string) {
  if (!call.actorId) return null;
  const trimmedAnswer = answer.trim();
  const recentMessages = call.core.store.messages(
    call.core.conversation.id,
    callTranscriptRows,
    { actorId: call.actorId },
  );
  const spokenRow = recentMessages.findLast(
    (row) => row.role === "assistant" && row.text.trim() === trimmedAnswer,
  );
  return spokenRow?.id ?? null;
}

export function createReply(room: CallRoom, call: Call, sentenceLimit?: number) {
  call.reply?.stop();
  const detail = voiceSetting("detail", (key) => room.readPreference(key));
  const characterLimit = detail === "normal" ? spokenCharacterLimits.normal : spokenCharacterLimits.short;
  const reply = new CallReply({
    speak: (text, options) => room.engine.speak(text, room.spokenLanguageCode(), options),
    caption: (caption) => room.host.speech(caption),
    speaking: () => {
      room.tones.stopThinking(call);
      hearPieces(room, call, { pieces: [] });
      call.state = "speaking";
      room.host.changed();
    },
    waiting: (afterAcknowledgment) => {
      call.state = "thinking";
      room.tones.startThinking(call, afterAcknowledgment ? callTimings.thinkEvery : callTimings.thinkAfter);
      room.host.changed();
    },
    finished: (shouldEndCall, error) => {
      if (call !== room.call || call.reply !== reply) return;
      call.reply = undefined;
      if (error) room.host.toast("error", errorMessage(error));
      if (shouldEndCall) return room.runReportingErrors(() => room.endCall());
      room.resumeListening(call);
    },
  }, characterLimit, sentenceLimit);
  call.reply = reply;
  return reply;
}
