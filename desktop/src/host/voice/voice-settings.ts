import { voiceDefaults, voiceRanges } from "../../../../src/adapters/voice/voice";
import type { VoiceSettings } from "../../../../src/domain/voice";
import type { Preferences } from "../../../../src/ports/persistence";
import { t } from "../../../../src/i18n/core";

const settingRules: Partial<Record<string, (settingValue: unknown) => boolean>> = {
  detail: (settingValue) => settingValue === "short" || settingValue === "normal",
  language: (settingValue) => /^(auto|[a-z]{2,3})$/.test(String(settingValue)),
};

function isValidSetting(setting: string, settingValue: unknown) {
  const fallback = voiceDefaults[setting as keyof VoiceSettings];
  if (fallback === undefined || typeof settingValue !== typeof fallback) return false;
  return !Object.hasOwn(settingRules, setting) || settingRules[setting]!(settingValue);
}

export function saveVoiceSettings(store: Preferences, changes: Partial<VoiceSettings>) {
  for (const [setting, settingValue] of Object.entries(changes)) {
    if (!isValidSetting(setting, settingValue))
      throw new Error(t("voice.badSetting", { name: setting }));
    store.setPreference(`voice:${setting}`, String(settingValue));
  }
}

export const clampToVoiceRange = (
  name: keyof typeof voiceRanges,
  settingValue: unknown,
) =>
  typeof settingValue === "number" && Number.isFinite(settingValue)
    ? Math.min(
        voiceRanges[name][1],
        Math.max(voiceRanges[name][0], settingValue),
      )
    : undefined;
