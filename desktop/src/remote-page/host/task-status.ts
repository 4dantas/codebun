import type { Tone } from "../design";

export const isWorking = (state: string) =>
  ["queued", "starting", "running", "waiting"].includes(state);
export const stateTone: Record<string, Tone> = {
  running: "accent",
  starting: "accent",
  waiting: "warning",
  completed: "success",
  failed: "error",
};
