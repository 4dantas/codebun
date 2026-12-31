import type { pt } from "./chat.pt";
import messages from "./chat.es.json";

export const es: Record<keyof typeof pt, string> = messages;
