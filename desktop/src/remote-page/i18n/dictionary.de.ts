import { de as chat } from "./chat.de";
import { de as orchestrator } from "./orchestrator.de";
import { de as remote } from "./remote.de";
import { de as rich } from "./rich.de";
import type { pt } from "./dictionary.pt";

export const de: Record<keyof typeof pt, string> = {
  ...remote,
  ...chat,
  ...orchestrator,
  ...rich,
};
