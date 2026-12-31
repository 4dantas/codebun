import { type SshDestination } from "./ssh-password";
import { requireCancellation } from "../execution/receipts";
import type { MachineRequest } from "./requests";
import { PROBE_TIMEOUT_MS, MachineChannel } from "./machine-channel";
export { MachineChannel } from "./machine-channel";
export { REMOTE_PATH_EXPORT, sshArguments, MachineFailure, connectionFailure, prepareSshCommand } from "./ssh-command";
const JOB_TIMEOUT_MS = 31 * 60_000;
const CANCEL_TIMEOUT_MS = 8_000;
const SETUP_TIMEOUT_MS = 12 * 60_000;

export async function requestMachine(
  address: SshDestination,
  request: MachineRequest,
  signal?: AbortSignal,
) {
  const channel = await MachineChannel.open(address, signal, request.action);
  const timeout =
    request.action === "probe" || request.action === "agents"
      ? PROBE_TIMEOUT_MS
      : request.action === "execute" ||
          request.action === "workInDirectory" ||
          request.action === "installAgent"
        ? JOB_TIMEOUT_MS
        : SETUP_TIMEOUT_MS;
  try {
    return await channel.request(request, timeout, signal);
  } catch (failure) {
    if (
      signal?.aborted &&
      (request.action === "execute" || request.action === "workInDirectory") &&
      request.receipt
    ) {
      await cancelSshOperation(address, request.receipt);
    }
    throw failure;
  } finally {
    channel.close();
  }
}

export async function cancelSshOperation(
  address: SshDestination,
  receipt: string,
) {
  await requireCancellation(
    requestMachine(
      address,
      { action: "cancel", receipt },
      AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    ),
  );
}
