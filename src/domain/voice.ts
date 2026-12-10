export type VoiceSettings = {
  speaker: number;
  speed: number;
  tones: boolean;
  toneLevel: number;
  sensitivity: number;
  silenceMs: number;
  language: string;
  detail: "short" | "normal";
};
