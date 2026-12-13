import { pt as chat } from "./chat.pt";
import { pt as orchestrator } from "./orchestrator.pt";
import { pt as remote } from "./remote.pt";
import { pt as rich } from "./rich.pt";

export const pt = {
  ...remote,
  ...chat,
  ...orchestrator,
  ...rich,
};
