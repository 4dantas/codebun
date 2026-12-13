import { en as chat } from "./chat.en";
import { en as orchestrator } from "./orchestrator.en";
import { en as remote } from "./remote.en";
import { en as rich } from "./rich.en";
import type { pt } from "./dictionary.pt";

export const en: Record<keyof typeof pt, string> = {
  ...remote,
  ...chat,
  ...orchestrator,
  ...rich,
};
