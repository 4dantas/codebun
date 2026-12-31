import type { pt } from "./chat.pt";
import messages from "./chat.en.json";

export const en: Record<keyof typeof pt, string> = messages;
