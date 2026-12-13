import type { ToolActivity } from "./types";

export function parseStep(text: string): ToolActivity {
  try {
    const step = JSON.parse(text);
    if (step && typeof step.title === "string") return step;
  } catch {}
  return { title: text, state: "unknown" };
}

export function isToolRunning(state: string): boolean {
  return /^(running|started|in[_ -]?progress)$/i.test(state);
}

export function isToolFailed(state: string): boolean {
  return /^(fail(?:ed|ure)?|error|declined|rejected)$/i.test(state);
}

export function isToolTerminal(state: string): boolean {
  return isToolFailed(state) || /^(completed?|success|succeeded|done|cancell?ed|interrupted|aborted)$/i.test(state);
}
