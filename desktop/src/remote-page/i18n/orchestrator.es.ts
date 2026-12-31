import type { pt } from "./orchestrator.pt";
import messages from "./orchestrator.es.json";

export const es: Record<keyof typeof pt, string> = messages;
