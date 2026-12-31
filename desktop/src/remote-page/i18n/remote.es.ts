import type { pt } from "./remote.pt";
import messages from "./remote.es.json";

export const es: Record<keyof typeof pt, string> = messages;
