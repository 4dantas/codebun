import { ExecutorSetupError } from "./podman";
import { setTimeout as wait } from "node:timers/promises";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
export { saveReceipt, readReceipt } from "./receipt-storage";

const maxRecoveryMs = 31 * 60_000;
const pendingIntervalMs = 10_000;

export function isPendingReceipt(reply: unknown) {
  return (
    !!reply &&
    typeof reply === "object" &&
    "pending" in reply &&
    (reply.pending === "running" || reply.pending === "accepted")
  );
}

const delaysMs = [100, 500, 1500, 3000];

export async function requireCancellation(request: Promise<unknown>) {
  const reply = await request.catch(() => undefined);
  if (
    !reply ||
    typeof reply !== "object" ||
    !("requested" in reply) ||
    reply.requested !== true
  )
    throw new OutcomeUnknownError(t("execution.lostReply"));
}

export async function recoverReply(
  read: () => Promise<unknown>,
  signal: AbortSignal,
) {
  const deadline = Date.now() + maxRecoveryMs;
  let misses = 0;
  let delay = delaysMs[0]!;
  while (Date.now() < deadline) {
    await wait(delay, undefined, { signal });
    const receipt = await read().catch((failure) => {
      if (
        failure instanceof OutcomeUnknownError ||
        failure instanceof ExecutorSetupError
      )
        throw failure;
      return undefined;
    });
    signal.throwIfAborted();
    if (isPendingReceipt(receipt)) {
      misses = 0;
      delay = Math.min(pendingIntervalMs, delay * 2);
    } else if (receipt) return receipt;
    else {
      const next = delaysMs[++misses];
      if (next === undefined) break;
      delay = next;
    }
  }
  throw new OutcomeUnknownError(t("execution.lostReply"));
}
