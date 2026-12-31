import type { DictationOptions } from "../../../../src/adapters/voice/voice";
import { isCallFarewell, isHangupCommand } from "../../../../src/adapters/voice/voice-farewell";
import { errorMessage, terminalStates } from "../../../../src/domain/types";
import { isLocale } from "../../../../src/i18n";
import { t } from "../../../../src/i18n/core";
import { hearPieces, sayGoodbye, takeTurn } from "./call-replies";
import type { Call, CallRoom } from "./call-state";

function levelAndTranscriptOptions(room: CallRoom, call: Call, isCurrentStep: () => boolean): DictationOptions {
  return {
    onLevel: (level) => {
      if (!isCurrentStep()) return;
      room.host.level(level);
    },
    onPreview: (text) => {
      if (isCurrentStep() && call.state === "listening")
        hearPieces(room, call, { pieces: call.heardPieces, preview: text });
    },
    onPiece: (piece) => {
      if (isCurrentStep()) hearPieces(room, call, { pieces: [...call.heardPieces, piece] });
    },
  };
}

function speechStageOptions(room: CallRoom, call: Call, isCurrentStep: () => boolean): DictationOptions {
  return {
    onSpeech: () => {
      if (isCurrentStep()) call.hasHeardSpeech = true;
    },
    onListeningPause: () => {
      if (isCurrentStep() && call.state === "listening" && !call.muted)
        room.tones.playFeedback(call, "listening");
    },
    onSpeechResumed: () => {
      if (isCurrentStep() && call.state === "listening") room.tones.stopFeedback(call);
    },
    onRecorded: () => {
      if (!isCurrentStep()) return;
      call.state = "transcribing";
      room.tones.startThinking(call);
      room.host.changed();
    },
  };
}

function callRecordingOptions(room: CallRoom, call: Call, isCurrentStep: () => boolean): DictationOptions {
  return {
    untilSilence: true,
    allowHesitation:
      !room.readPreference("voice:silenceMs") && !process.env.CODEBUN_VAD_SILENCE_MS,
    hold: true,
    ...levelAndTranscriptOptions(room, call, isCurrentStep),
    ...speechStageOptions(room, call, isCurrentStep),
  };
}

export async function listen(room: CallRoom, call: Call) {
  hearPieces(room, call, { pieces: [] });
  const isCurrentStep = (): boolean =>
    call === room.call && call.microphone === startingMicrophone;
  const startingMicrophone = room.engine.startDictation(
    callRecordingOptions(room, call, isCurrentStep),
  );
  call.microphone = startingMicrophone;
  let text: string;
  try {
    text = await (await startingMicrophone).text;
  } catch (error) {
    if (isCurrentStep()) muteAfterMicrophoneFailure(room, call, error);
    return;
  }
  if (!isCurrentStep()) return;
  return acceptRecording(room, call, text);
}

function acceptRecording(room: CallRoom, call: Call, text: string) {
  call.microphone = undefined;
  call.hasHeardSpeech = false;
  const utterance = [...call.heardPieces, text].filter(Boolean).join(" ");
  if (utterance === "" && call.state !== "transcribing")
    return muteAfterMicrophoneFailure(
      room,
      call,
      new Error(t("voice.noMicrophone")),
    );
  if (!utterance) return room.resumeListening(call);
  hearPieces(room, call, { pieces: [utterance] });
  return answerUtterance(room, call, utterance);
}

function answerUtterance(room: CallRoom, call: Call, utterance: string) {
  if (isHangupCommand(utterance)) return room.endCall();
  const language = room.spokenLanguageCode();
  if (isLocale(language) && isCallFarewell(utterance, language) && !hasPendingCallWork(call))
    return sayGoodbye(room, call, { utterance, language });
  if (room.host.interceptCallSpeech(utterance))
    return room.resumeListening(call);
  takeTurn(room, call, utterance);
}

function hasPendingCallWork(call: Call) {
  return call.core.callPending() || call.core.tasks.some(
    (task) => !terminalStates.includes(task.state) && call.core.callOf(task) === call.actorId,
  );
}

function muteAfterMicrophoneFailure(room: CallRoom, call: Call, error: unknown) {
  room.host.toast("error", errorMessage(error));
  room.silenceCall(call);
  call.muted = true;
  room.resumeListening(call);
}
