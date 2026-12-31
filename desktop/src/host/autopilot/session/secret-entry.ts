import { secretRefusal } from "../../../../../src/domain/autopilot/critical-actions";
import type { AutopilotSecretField, PreparedAutopilotSecret } from "../../../../../src/ports/autopilot";
import { agentNotes } from "../../computer-control/agent-notes";
import { type ScreenVm } from "../screen-vm";
import { untilStopped } from "./clock";

import { SecretRequest } from "./screen-ports";
import { AutopilotScreenState } from "./screen-state";

function isExactOrigin(origin: string) {
  if (!/^https?:\/\//.test(origin) || !URL.canParse(origin)) return false;
  return new URL(origin).origin === origin;
}

function requireSecretField(screen: AutopilotScreenState, field: AutopilotSecretField) {
  screen.assertScreenAvailable();
  if (!screen.vm || screen.pauseHold || screen.permissionId || screen.pendingSteps)
    throw new Error("Autopiloto must be ready and waiting for the secret.");
  if (field.submits !== true) throw new Error("Autopiloto requires submits=true for a secret.");
  if (!isExactOrigin(field.origin) || !field.selector.trim())
    throw new Error("Provide the exact website origin and a field selector.");
  return screen.vm;
}

function isFillable(screen: AutopilotScreenState, secretRequest: SecretRequest) {
  const isStale = secretRequest.cancellation.signal.aborted || !!secretRequest.filling;
  const isReplaced = screen.secretRequest !== secretRequest;
  return !isStale && !isReplaced && !screen.pauseHold && screen.isTurnRunning;
}

function clearSecret(screen: AutopilotScreenState, secretRequest: SecretRequest) {
  if (screen.secretRequest !== secretRequest) return;
  screen.secretRequest = undefined;
  screen.idle.schedule();
  screen.ports.changed();
}

export async function prepareSecretEntry(
  screen: AutopilotScreenState,
  field: AutopilotSecretField,
): Promise<PreparedAutopilotSecret> {
  const vm = requireSecretField(screen, field);
  const secretRequest: SecretRequest = { cancellation: new AbortController() };
  screen.secretRequest = secretRequest;
  screen.interruptAgent(agentNotes.secretFinished);
  try {
    await untilStopped(screen.lifetime.signal, vm.inspectField({ origin: field.origin, selector: field.selector }));
    if (secretRequest.cancellation.signal.aborted) throw new Error("The turn ended before the sign-in was ready.");
  } catch (failure) {
    clearSecret(screen, secretRequest);
    throw failure;
  }
  return {
    screenId: screen.ports.screenId,
    cancelled: secretRequest.cancellation.signal,
    execute: (secret) => fillSecret(screen, secretRequest, { ...field, secret, submits: true }),
    dispose: async () => {
      await secretRequest.filling?.catch(() => undefined);
      clearSecret(screen, secretRequest);
    },
  };
}

async function fillSecret(
  screen: AutopilotScreenState,
  secretRequest: SecretRequest,
  entry: Parameters<ScreenVm["fillSecret"]>[0],
) {
  screen.lifetime.signal.throwIfAborted();
  if (!isFillable(screen, secretRequest)) throw new Error(secretRefusal);
  secretRequest.filling = untilStopped(screen.lifetime.signal, screen.vm!.fillSecret(entry));
  screen.ports.changed();
  try {
    await secretRequest.filling;
    return { filled: true as const };
  } finally {
    clearSecret(screen, secretRequest);
  }
}
