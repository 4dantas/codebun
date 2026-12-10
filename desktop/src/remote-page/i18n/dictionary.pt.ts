import { pt as chat } from "./chat.pt";
import { pt as orchestrator } from "./orchestrator.pt";
import { pt as remote } from "./remote.pt";

export const pt = {
  ...remote,
  ...chat,
  ...orchestrator,
};
