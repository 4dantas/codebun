import { es as chat } from "./chat.es";
import { es as orchestrator } from "./orchestrator.es";
import { es as remote } from "./remote.es";
import { es as rich } from "./rich.es";
import type { pt } from "./dictionary.pt";

export const es: Record<keyof typeof pt, string> = {
  ...remote,
  ...chat,
  ...orchestrator,
  ...rich,
};
