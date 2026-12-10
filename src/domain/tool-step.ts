import type { ToolStep } from "./types";

export function parseStep(text: string): ToolStep {
  try {
    const step = JSON.parse(text);
    if (step && typeof step.title === "string") return step;
  } catch {}
  return { title: text, state: "unknown" };
}
