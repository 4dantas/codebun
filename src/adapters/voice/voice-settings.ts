import type { VoiceSettings } from "../../domain/voice";
import { coreLocale } from "../../i18n/core";

export const voiceDefaults: VoiceSettings = {
  speaker: 0,
  speed: 1.05,
  tones: true,
  toneLevel: 0.12,
  sensitivity: 0.004,
  silenceMs: 1100,
  language: "auto",
  detail: "short",
};
const preferenceEnvironmentKeys: Partial<Record<keyof VoiceSettings, string>> = {
  speaker: "CODEBUN_TTS_VOICE",
  speed: "CODEBUN_TTS_SPEED",
  toneLevel: "CODEBUN_TONE_LEVEL",
  sensitivity: "CODEBUN_VAD_THRESHOLD",
  silenceMs: "CODEBUN_VAD_SILENCE_MS",
};
export const voiceRanges = {
  speaker: [0, 9],
  speed: [0.5, 2],
  toneLevel: [0, 1],
  sensitivity: [0.002, 0.1],
  silenceMs: [300, 5000],
} satisfies Partial<Record<keyof VoiceSettings, [number, number]>>;
type PreferenceReader = (key: string) => string | undefined;
const noSavedPreference: PreferenceReader = () => undefined;

function parseVoicePreference<K extends keyof VoiceSettings>(name: K, raw: string): VoiceSettings[K] | undefined {
  if (!raw) return undefined;
  const fallback = voiceDefaults[name];
  if (typeof fallback === "boolean") return (raw !== "0" && raw !== "false") as VoiceSettings[K];
  if (typeof fallback === "number") {
    const numericPreference = Number(raw);
    if (!Number.isFinite(numericPreference)) return undefined;
    const [low, high] = voiceRanges[name as keyof typeof voiceRanges];
    return Math.min(high, Math.max(low, numericPreference)) as VoiceSettings[K];
  }
  return raw as VoiceSettings[K];
}
export function voiceSetting<K extends keyof VoiceSettings>(name: K, preference: PreferenceReader = noSavedPreference): VoiceSettings[K] {
  const environmentKey = preferenceEnvironmentKeys[name];
  return (
    parseVoicePreference(name, (environmentKey && process.env[environmentKey]) || "") ??
    parseVoicePreference(name, preference(`voice:${name}`) ?? "") ??
    voiceDefaults[name]
  );
}
export const voiceSettings = (preference: PreferenceReader = noSavedPreference) =>
  Object.fromEntries(
    Object.keys(voiceDefaults).map((name) => [name, voiceSetting(name as keyof VoiceSettings, preference)]),
  ) as VoiceSettings;
export function spokenLanguage(preference: PreferenceReader = noSavedPreference, locale = coreLocale()) {
  const language = voiceSetting("language", preference);
  return language === "auto" ? locale : language;
}
