import { dispatchWorkerJob, workerEndpoint } from "./worker-job";
import { isPendingReceipt } from "./receipts";
import { directoryResult } from "../machines/directory-task";
import { workerResponse } from "../machines/worker-response";
import { unreachableMachine } from "../machines/failure";
import { isThisComputer } from "../../contracts/local-executor";
import { requestMachine } from "../machines/channel";
import { dispatchSshJob } from "../machines/executor";
import { isVirtualMachine, savedSshDestination } from "../machines/profiles";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { browserCredentials } from "../live/remote-browser";
import { type ExecutionJob, type ExecutionReply } from "./job";
import { ExecutorSetupError, runIsolatedJob } from "./podman";
import { configurationRoot, machineDirectory } from "./preferences";
import { estimateTaskResources } from "./executor-capacity";
import { maxRequestBytes, jobSchema, parseReply } from "./job-contract";
export { serveJob } from "./job-server";
export { executionPath, maxRequestBytes } from "./job-contract";

export async function dispatchJob(
  target: string,
  job: ExecutionJob,
  signal: AbortSignal,
  root = configurationRoot,
): Promise<ExecutionReply> {
  const directory = isThisComputer(target)
    ? root
    : machineDirectory(target, root);
  if (directory === root || isVirtualMachine(directory)) {
    const { displayId, ...payload } = job;
    const validated = jobSchema.parse(payload);
    Object.assign(validated.limits, estimateTaskResources(validated.limits));
    const execution = displayId ? { ...validated, displayId } : validated;
    return parseReply(await runIsolatedJob(execution, directory, signal));
  }
  return dispatchRemoteJob(target, job, signal, root);
}

export async function dispatchRemoteJob(
  target: string,
  job: ExecutionJob,
  signal: AbortSignal,
  root = configurationRoot,
): Promise<ExecutionReply> {
  if (isThisComputer(target)) throw new ExecutorSetupError(unreachableMachine);
  const directory = machineDirectory(target, root);
  if (isVirtualMachine(directory))
    throw new ExecutorSetupError(unreachableMachine);
  const { displayId, receipt, ...payload } = job;
  const validated = jobSchema.parse(payload);
  const execution = displayId ? { ...validated, displayId } : validated;
  const address = savedSshDestination(directory);
  if (address)
    return parseReply(
      await dispatchSshJob(
        { target, directory, address },
        execution,
        signal,
        receipt,
      ),
    );
  return dispatchWorkerJob(
    directory,
    { job: validated, displayId, receipt },
    signal,
  );
}

export async function retrieveRemoteReply(
  target: string,
  receipt: string,
  signal: AbortSignal,
) {
  const directory = machineDirectory(target);
  const address = savedSshDestination(directory);
  if (address) {
    const reply = await requestMachine(
      address,
      { action: "recover", receipt },
      signal,
    );
    if (isPendingReceipt(reply)) throw new Error(t("execution.sshPending"));
    if (!reply) throw new OutcomeUnknownError(t("execution.lostReply"));
    if (reply && typeof reply === "object" && "problem" in reply)
      directoryResult(reply);
    return parseReply(reply);
  }
  const response = await fetch(workerEndpoint(directory), {
    method: "POST",
    body: "{}",
    headers: { "X-CodeBun-Execution": "1", "X-CodeBun-Recover": receipt },
    tls: browserCredentials(directory),
    redirect: "error",
    signal,
  });
  const reply = await workerResponse(response, maxRequestBytes);
  if (isPendingReceipt(reply)) throw new Error(t("execution.sshPending"));
  return parseReply(reply);
}
