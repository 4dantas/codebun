import { kokoroDirectory, hasKokoro } from "./voice-installation";
import { startDictation, type DictationOptions } from "./voice-dictation";
import type { AudioWorkers } from "./voice-process";
import { stopRecognition } from "./voice-recognition";
import type { VoiceSettings } from "../../domain/voice";
import { speak, type SpeechOptions } from "./voice-speech";
import { stopSpeechEngine, warmSpeech } from "./voice-speech-worker";

export {
  recorderCommands,
  startDictation,
  type Dictation,
  type DictationOptions,
} from "./voice-dictation";
export {
  installParts,
  installVoice,
  recognitionInstalled,
  kokoroState,
  voiceDownloadSize,
  voiceInstalled,
  voiceSupported,
  type VoicePart,
} from "./voice-installation";
export { loudness, recognitionAudio, Segmenter, wav } from "./voice-pcm";
export {
  recognitionText,
  recognizerCommand,
  recognizerScript,
  stopRecognition,
  stripNoiseMarkers,
  transcribe,
  warmRecognition,
} from "./voice-recognition";
export {
  spokenLanguage,
  voiceDefaults,
  voiceRanges,
  voiceSetting,
  voiceSettings,
} from "./voice-settings";
export {
  playerCommand,
  speak,
  type Speech,
  type SpeechOptions,
  type SpeechPiece,
} from "./voice-speech";
export { readyToSpeak, speakable, speechPieces } from "./voice-speech-text";
export {
  speechEngineScript,
  stopSpeechEngine,
  warmSpeech,
} from "./voice-speech-worker";

export function createVoiceAudio(
  readVoiceSettings: () => VoiceSettings,
  readSpokenLanguage: () => string,
) {
  const workers: AudioWorkers = {};
  let captureGeneration = 0;
  return {
    startDictation(options?: DictationOptions) {
      const generation = captureGeneration;
      return startDictation(
        options,
        { ...readVoiceSettings(), language: readSpokenLanguage() },
        workers,
        () => captureGeneration === generation,
      );
    },
    stopRecognition() {
      captureGeneration++;
      stopRecognition(workers);
    },
    speak: (
      text: string,
      language = readSpokenLanguage(),
      overrides?: SpeechOptions,
    ) => {
      const { speaker } = readVoiceSettings();
      return speak(
        text,
        language,
        {
          speaker: overrides?.speaker ?? speaker,
          onPiece: overrides?.onPiece,
          playAfter: overrides?.playAfter,
          useCallIntonation: overrides?.useCallIntonation,
        },
        workers,
      );
    },
    warmSpeech: (hold?: boolean) => {
      warmSpeech(hold, workers, hasKokoro(readSpokenLanguage()) ? kokoroDirectory() : undefined);
    },
    stopSpeechEngine: () => stopSpeechEngine(workers),
  };
}
