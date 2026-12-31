import type { pt } from "./chat.pt";
import messages from "./chat.de.json";

export const de: Record<keyof typeof pt, string> = messages;
