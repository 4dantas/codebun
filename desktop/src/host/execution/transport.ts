import {
  isPendingReceipt,
  recoverReply,
  requireCancellation,
} from "./receipts";
import {
  acceptOperation,
  operationResult,
  markOperation,
} from "./receipt-storage";
import { recordOperation } from "../machines/recorded-operation";
import { directoryResult } from "../machines/directory-task";
import {
  executionCommands,
  recipeSchema,
} from "../../../../src/domain/project-recipe";
import { workerResponse } from "../machines/worker-response";
import { displayHeader, registerWorkerDisplay } from "./desktop-capture";
import { unreachableMachine, workerProblem } from "../machines/failure";
import { isThisComputer } from "../../contracts/local-executor";
import { requestMachine } from "../machines/channel";
import { dispatchSshJob } from "../machines/executor";
import { isVirtualMachine, savedSshDestination } from "../machines/profiles";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { browserCredentials, workerAddress } from "../live/remote-browser";
import {
  promptSchema,
  replySchema,
  type ExecutionJob,
  type ExecutionReply,
} from "./job";
import { ExecutorSetupError, runIsolatedJob } from "./podman";
import { configurationRoot, machineDirectory } from "./preferences";
import { estimateTaskResources } from "./executor-capacity";
import { isProjectFile } from "./project";

export const executionPath = "/v1/execute";
export const maxRequestBytes = 32 * 1024 * 1024;
const maxRoundTripMs = 31 * 60 * 1000;
const jobSchema = z
  .object({
    engine: z.string().min(1).max(200),
    model: z.string().max(256).optional(),
    effort: z.string().max(64).optional(),
    prompt: promptSchema,
    readOnly: z.boolean(),
    recipe: recipeSchema
      .pick({ tools: true, prepare: true, verify: true })
      .optional(),
    completion: z
      .object({
        nonce: z.string().uuid(),
        checks: executionCommands.max(12),
      })
      .strict()
      .optional(),
    files: z.record(z.string().refine(isProjectFile), z.string().base64()),
    limits: z
      .object({
        cpu: z.number().int().min(1).max(32).nullable(),
        memoryMiB: z.number().int().min(512).max(65536).nullable(),
        diskGiB: z.number().int().min(1).max(512).nullable(),
        internet: z.boolean(),
        lan: z.boolean(),
        credentials: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .refine((job) => !job.completion || (job.recipe && !job.readOnly));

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
  if (!existsSync(join(directory, "worker")))
    throw new ExecutorSetupError(unreachableMachine);
  const endpoint = workerAddress(
    readFileSync(join(directory, "worker"), "utf8").trim(),
  );
  endpoint.protocol = "https:";
  endpoint.pathname = executionPath;
  const tls = readWorkerCredentials(directory);
  const request = (recover = false, cancel = false) =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        "X-CodeBun-Execution": "1",
        ...(cancel ? { "X-CodeBun-Cancel": "1" } : {}),
        "Content-Type": "application/json",
        ...(receipt
          ? { [recover ? "X-CodeBun-Recover" : "X-CodeBun-Receipt"]: receipt }
          : {}),
        ...(displayId && !recover ? { [displayHeader]: displayId } : {}),
      },
      body: recover ? "{}" : JSON.stringify(validated),
      signal: cancel
        ? AbortSignal.timeout(5000)
        : AbortSignal.any([
            signal,
            AbortSignal.timeout(recover ? 5000 : maxRoundTripMs),
          ]),
      redirect: "error",
      tls,
      timeout: false,
    });
  const lookup = async () =>
    workerResponse(await request(true), maxRequestBytes);
  let response: Response | undefined;
  try {
    response = await request();
    return parseReply(await workerResponse(response, maxRequestBytes));
  } catch (failure) {
    signal.throwIfAborted();
    if ((response && !response.ok) || failure instanceof OutcomeUnknownError)
      throw failure;
    if (!response && didConnectionFailBeforeSending(failure))
      throw new ExecutorSetupError(unreachableMachine);
    if (!receipt) throw new OutcomeUnknownError(t("execution.lostReply"));
    return parseReply(await recoverReply(lookup, signal));
  } finally {
    if (signal.aborted && receipt)
      await requireCancellation(
        request(true, true).then((response) =>
          workerResponse(response, maxRequestBytes),
        ),
      );
  }
}

function parseReply(reply: unknown) {
  const parsed = replySchema.safeParse(reply);
  if (!parsed.success)
    throw new OutcomeUnknownError(t("execution.invalidReply"));
  return parsed.data;
}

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
  const endpoint = workerAddress(
    readFileSync(join(directory, "worker"), "utf8").trim(),
  );
  endpoint.protocol = "https:";
  endpoint.pathname = executionPath;
  const response = await fetch(endpoint, {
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

const maxRunningJobs = 4;
let runningJobs = 0;

export async function serveJob(request: Request, directory: string) {
  if (
    request.method !== "POST" ||
    request.headers.get("X-CodeBun-Execution") !== "1" ||
    request.headers.has("origin")
  )
    return new Response(null, { status: 403 });
  const recover = request.headers.get("X-CodeBun-Recover");
  if (recover) {
    if (request.headers.get("X-CodeBun-Cancel") === "1") {
      try {
        await markOperation(recover, "cancel");
        return Response.json({ requested: true });
      } catch {
        return new Response(null, { status: 400 });
      }
    }
    const receipt = await operationResult(recover).catch(() => null);
    return receipt
      ? Response.json(receipt)
      : new Response(null, { status: 404 });
  }
  if (runningJobs >= maxRunningJobs) return new Response(null, { status: 429 });
  const screen = request.headers.get(displayHeader);
  const display = screen && registerWorkerDisplay(screen);
  if (screen && !display) return new Response(null, { status: 400 });
  runningJobs++;
  try {
    const parsed = jobSchema.safeParse(
      await request.json().catch(() => undefined),
    );
    if (!parsed.success) return new Response(null, { status: 400 });
    const job = display
      ? { ...parsed.data, displayId: display.screen }
      : parsed.data;
    const execute = async (signal: AbortSignal) =>
      parseReply(await runIsolatedJob(job, directory, signal));
    const receipt = request.headers.get("X-CodeBun-Receipt");
    if (!receipt) return Response.json(await execute(request.signal));
    if (!(await acceptOperation(receipt))) {
      const previous = await operationResult(receipt);
      if (!previous || isPendingReceipt(previous))
        throw new OutcomeUnknownError(t("execution.lostReply"));
      return Response.json(previous);
    }
    const reply = await recordOperation(receipt, execute, workerProblem);
    return Response.json(reply, {
      status:
        reply && typeof reply === "object" && "error" in reply ? 502 : 200,
    });
  } catch (failure) {
    return Response.json(workerProblem(failure), { status: 502 });
  } finally {
    if (display) display.close();
    runningJobs--;
  }
}
