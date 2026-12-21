import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { recoverReply } from "../execution/receipts";
import { MachineFailure, requestMachine, cancelSshOperation } from "./channel";
import type { MachineRequest } from "./requests";
import type { SshDestination } from "./ssh-password";

const receiptTimeoutMs = 5_000;
type Operation = Extract<
  MachineRequest,
  { action: "execute" | "workInDirectory" }
>;

export async function dispatchSshOperation(
  address: SshDestination,
  request: Operation,
  signal: AbortSignal,
) {
  try {
    return await requestMachine(address, request, signal);
  } catch (failure) {
    if (failure instanceof OutcomeUnknownError) throw failure;
    signal.throwIfAborted();
    if (!(failure instanceof MachineFailure) || !failure.submitted)
      throw failure;
    const receipt = request.receipt;
    if (!receipt) throw new OutcomeUnknownError(t("execution.lostReply"));
    try {
      return await recoverReply(
        () =>
          requestMachine(
            address,
            { action: "recover", receipt },
            AbortSignal.any([signal, AbortSignal.timeout(receiptTimeoutMs)]),
          ),
        signal,
      );
    } finally {
      if (signal.aborted) await cancelSshOperation(address, receipt);
    }
  }
}
