import { fr as chat } from "./chat.fr";
import { fr as orchestrator } from "./orchestrator.fr";
import { fr as remote } from "./remote.fr";
import { fr as rich } from "./rich.fr";
import type { pt } from "./dictionary.pt";

export const fr: Record<keyof typeof pt, string> = {
  ...remote,
  ...chat,
  ...orchestrator,
  ...rich,
};
