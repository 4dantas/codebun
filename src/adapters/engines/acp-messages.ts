import type { CoreKey } from "../../i18n/core";
import type { EngineId } from "../../domain/types";

type AcpMessage =
  | "capability"
  | "noMcpHttp"
  | "noPlanMode"
  | "modelNotAnnounced"
  | "noEffortConfig"
  | "effortUnconfirmed";

export function acpMessageKey(engine: EngineId, message: AcpMessage): CoreKey {
  return engine === "antigravity" || engine === "cursor"
    ? `${engine}.${message}`
    : `acp.${message}`;
}
