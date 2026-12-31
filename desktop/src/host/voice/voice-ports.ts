import type { Coordinator } from "../../../../src/application/coordinator";
import { playTone, type Tone } from "../../../../src/adapters/voice/tones";
import {
  installVoice,
  recognitionInstalled,
  createVoiceAudio,
  voiceDownloadSize,
  kokoroState,
  voiceInstalled,
  voiceSupported,
} from "../../../../src/adapters/voice/voice";
import type { Locale } from "../../../../src/i18n";
import type { Events } from "../../contracts/protocol";

const hasConfiguredRecognition = () =>
  process.env.CODEBUN_STT_COMMAND || process.env.CODEBUN_STT === "openai";

const hasWhisperBinary = () => Bun.which("whisper-cli") || Bun.which("whisper-cpp");

const hasExternalRecognition = () =>
  !!(recognitionInstalled() || hasConfiguredRecognition() || hasWhisperBinary());

export const localVoiceEngine = {
  voiceSupported,
  voiceInstalled,
  voiceDownloadSize,
  kokoroState,
  installVoice,
  otherRecognition: hasExternalRecognition,
};
export type VoiceEngine = typeof localVoiceEngine &
  ReturnType<typeof createVoiceAudio> & { tone: typeof playTone };

export interface VoiceHost {
  interceptCallSpeech(utterance: string): boolean;
  engine?: Partial<VoiceEngine>;
  changed(): void;
  report(operation: string, error: unknown): void;
  locale(): Locale;
  level(microphoneLevel: number): void;
  speech(caption: Events["callSpeech"]): void;
  hearing(text: string): void;
  dictationPreview(text: string): void;
  piece(text: string): void;
  toast(kind: "info" | "error", text: string): void;
  core(): Coordinator;
  welcome(): boolean;
}

export interface VoiceRuntime {
  readonly host: VoiceHost;
  readonly engine: VoiceEngine;
  readPreference(key: string): string | undefined;
  spokenLanguageCode(): string;
  runReportingErrors(work: () => unknown): void;
}

export const waitForToneOrCut = async (tone: Tone, timeoutMs: number) => {
  const hasFinished = await Promise.race([
    tone.done.then(() => true),
    Bun.sleep(timeoutMs).then(() => false),
  ]);
  if (!hasFinished) tone.stop(true);
};
