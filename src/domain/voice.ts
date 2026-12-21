export type VoiceSettings = {
  speaker: number;
  tones: boolean;
  toneLevel: number;
  sensitivity: number;
  silenceMs: number;
  language: string;
  detail: "short" | "normal";
};
