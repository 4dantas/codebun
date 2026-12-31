import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { unreachableMachine } from "../machines/failure";
import { workerResponse } from "../machines/worker-response";
import { displayHeader } from "./desktop-capture";
import { executionPath, jobSchema, maxRequestBytes, parseReply } from "./job-contract";
import { recoverReply, requireCancellation } from "./receipts";
import { browserCredentials, workerAddress } from "../live/remote-browser";
import { ExecutorSetupError } from "./podman";

const maxRoundTripMs = 31 * 60 * 1000;

function readWorkerCredentials(directory: string) {
  try {
    return browserCredentials(directory);
  } catch {
    throw new ExecutorSetupError(unreachableMachine);
  }
}

const unsentConnectionCodes = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "FailedToOpenSocket",
];

function didConnectionFailBeforeSending(failure: unknown) {
  return (
    failure instanceof Error &&
    "code" in failure &&
    unsentConnectionCodes.includes(String(failure.code))
  );
}

interface WorkerSubmission {
  job: z.infer<typeof jobSchema>;
  displayId?: string;
  receipt?: string;
}

interface WorkerCall {
  recover?: boolean;
  cancel?: boolean;
}

export function workerEndpoint(directory: string) {
  const endpoint = workerAddress(
    readFileSync(join(directory, "worker"), "utf8").trim(),
  );
  endpoint.protocol = "https:";
  endpoint.pathname = executionPath;
  return endpoint;
}

function workerHeaders(
  { displayId, receipt }: WorkerSubmission,
  { recover, cancel }: WorkerCall,
) {
  return {
    "X-CodeBun-Execution": "1",
    ...(cancel ? { "X-CodeBun-Cancel": "1" } : {}),
    "Content-Type": "application/json",
    ...(receipt
      ? { [recover ? "X-CodeBun-Recover" : "X-CodeBun-Receipt"]: receipt }
      : {}),
    ...(displayId && !recover ? { [displayHeader]: displayId } : {}),
  };
}

function workerCallSignal(signal: AbortSignal, { recover, cancel }: WorkerCall) {
  if (cancel) return AbortSignal.timeout(5000);
  return AbortSignal.any([
    signal,
    AbortSignal.timeout(recover ? 5000 : maxRoundTripMs),
  ]);
}

export async function dispatchWorkerJob(
  directory: string,
  submission: WorkerSubmission,
  signal: AbortSignal,
) {
  if (!existsSync(join(directory, "worker")))
    throw new ExecutorSetupError(unreachableMachine);
  const endpoint = workerEndpoint(directory);
  const tls = readWorkerCredentials(directory);
  const call = (mode: WorkerCall = {}) =>
    fetch(endpoint, {
      method: "POST",
      headers: workerHeaders(submission, mode),
      body: mode.recover ? "{}" : JSON.stringify(submission.job),
      signal: workerCallSignal(signal, mode),
      redirect: "error",
      tls,
      timeout: false,
    });
  try {
    return await receiveReply(call, submission.receipt, signal);
  } finally {
    if (signal.aborted && submission.receipt)
      await requireCancellation(
        call({ recover: true, cancel: true }).then((response) =>
          workerResponse(response, maxRequestBytes),
        ),
      );
  }
}

async function receiveReply(
  call: (mode?: WorkerCall) => Promise<Response>,
  receipt: string | undefined,
  signal: AbortSignal,
) {
  const lookup = async () =>
    workerResponse(await call({ recover: true }), maxRequestBytes);
  let response: Response | undefined;
  try {
    response = await call();
    return parseReply(await workerResponse(response, maxRequestBytes));
  } catch (failure) {
    signal.throwIfAborted();
    if ((response && !response.ok) || failure instanceof OutcomeUnknownError)
      throw failure;
    if (!response && didConnectionFailBeforeSending(failure))
      throw new ExecutorSetupError(unreachableMachine);
    if (!receipt) throw new OutcomeUnknownError(t("execution.lostReply"));
    return parseReply(await recoverReply(lookup, signal));
  }
}
