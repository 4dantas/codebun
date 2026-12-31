import { t } from "../../i18n/core";
import type { EngineId, TurnResult } from "../../domain/types";
import { isNativeAcpEngine } from "../../domain/types";
import { isKimiSubscriptionDenied } from "../../application/authentication";
import { nativeAuthenticationError } from "./native-authentication";
import { withTimeout } from "./model-settings";
import { RpcProcess, OutcomeUnknownError } from "./rpc";
import type { AcpSessionState } from "./acp-state";

export function acpAccessError(error: unknown, engine: EngineId) {
  if (isKimiSubscriptionDenied(error, engine))
    return new Error(t("auth.kimiSubscriptionDenied"));
  return nativeAuthenticationError(error, engine);
}

const reportsAccessErrors = (engine: EngineId) =>
  engine === "cursor" || engine === "opencode" || isNativeAcpEngine(engine);

export function acpTurns(
  rpc: RpcProcess,
  agent: { engine: EngineId; name: string; instructions?: string },
  acpState: AcpSessionState,
) {
  const { engine, name: agentName, instructions } = agent;
  let active: Promise<TurnResult> | undefined;
  let areInstructionsPending = true;
  return {
    async turn(prompt: string) {
      if (active)
        throw new Error(t("adapter.turnRunning", { name: agentName }));
      acpState.text = "";
      acpState.toolCalls.clear();
      const isCommand = prompt.startsWith("/");
      const content =
        areInstructionsPending && !isCommand
          ? instructions + "\n\n" + prompt
          : prompt;
      if (!isCommand) areInstructionsPending = false;
      active = rpc
        .request(
          "session/prompt",
          { sessionId: acpState.id, prompt: [{ type: "text", text: content }] },
          0,
        )
        .then((response) => ({
          text: acpState.text,
          status:
            response.stopReason === "cancelled"
              ? ("cancelled" as const)
              : ("completed" as const),
        }))
        .catch((error) => {
          throw (
            (reportsAccessErrors(engine) && acpAccessError(error, engine)) ||
            error
          );
        })
        .finally(() => {
          active = undefined;
        });
      return active;
    },
    async interrupt() {
      if (!active) return;
      const interrupted = active;
      rpc.notify("session/cancel", { sessionId: acpState.id });
      await withTimeout(
        interrupted,
        15000,
        () =>
          new OutcomeUnknownError(
            t("adapter.cancelUnconfirmed", { name: agentName }),
          ),
      );
    },
  };
}
