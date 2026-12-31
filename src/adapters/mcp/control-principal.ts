import { t } from "../../i18n/core";
import type { Coordinator } from "../../application/coordinator";

export function assertPrincipal(
  core: Coordinator,
  actorId: string,
  messageKey:
    | "control.goalReadPrincipal"
    | "control.goalUpdatePrincipal"
    | "models.principalOnly"
    | "execution.sshPrincipalOnly",
) {
  if (core.actor(actorId) !== core.main) throw new Error(t(messageKey));
}
