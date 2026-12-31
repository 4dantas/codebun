import type { ExecutionReply } from "./job";
import { isPendingReceipt } from "./receipts";
import {
  acceptOperation,
  operationResult,
  markOperation,
} from "./receipt-storage";
import { recordOperation } from "../machines/recorded-operation";
import { displayHeader, registerWorkerDisplay } from "./desktop-capture";
import { workerProblem } from "../machines/failure";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { runIsolatedJob } from "./podman";
import { jobSchema, parseReply } from "./job-contract";

export const maxRunningJobs = 4;

export let runningJobs = 0;

export async function serveJob(request: Request, directory: string) {
  if (!isExecutionRequest(request)) return new Response(null, { status: 403 });
  const recover = request.headers.get("X-CodeBun-Recover");
  if (recover)
    return serveRecovery(
      recover,
      request.headers.get("X-CodeBun-Cancel") === "1",
    );
  return serveExecution(request, directory);
}

function isExecutionRequest(request: Request) {
  return (
    request.method === "POST" &&
    request.headers.get("X-CodeBun-Execution") === "1" &&
    !request.headers.has("origin")
  );
}

async function serveRecovery(receipt: string, isCancellation: boolean) {
  if (isCancellation) {
    try {
      await markOperation(receipt, "cancel");
      return Response.json({ requested: true });
    } catch {
      return new Response(null, { status: 400 });
    }
  }
  const stored = await operationResult(receipt).catch(() => null);
  return stored ? Response.json(stored) : new Response(null, { status: 404 });
}

async function serveExecution(request: Request, directory: string) {
  if (runningJobs >= maxRunningJobs) return new Response(null, { status: 429 });
  const screen = request.headers.get(displayHeader);
  const display = screen ? registerWorkerDisplay(screen) : undefined;
  if (screen && !display) return new Response(null, { status: 400 });
  runningJobs++;
  try {
    return await runRequestedJob(request, directory, display?.screen);
  } catch (failure) {
    return Response.json(workerProblem(failure), { status: 502 });
  } finally {
    if (display) display.close();
    runningJobs--;
  }
}

async function runRequestedJob(
  request: Request,
  directory: string,
  displayId: string | undefined,
) {
  const parsed = jobSchema.safeParse(
    await request.json().catch(() => undefined),
  );
  if (!parsed.success) return new Response(null, { status: 400 });
  const job = displayId ? { ...parsed.data, displayId } : parsed.data;
  const execute = async (signal: AbortSignal) =>
    parseReply(await runIsolatedJob(job, directory, signal));
  const receipt = request.headers.get("X-CodeBun-Receipt");
  if (!receipt) return Response.json(await execute(request.signal));
  return runAcceptedJob(receipt, execute);
}

async function runAcceptedJob(
  receipt: string,
  execute: (signal: AbortSignal) => Promise<ExecutionReply>,
) {
  if (!(await acceptOperation(receipt))) {
    const previous = await operationResult(receipt);
    if (!previous || isPendingReceipt(previous))
      throw new OutcomeUnknownError(t("execution.lostReply"));
    return Response.json(previous);
  }
  const reply = await recordOperation(receipt, execute, workerProblem);
  return Response.json(reply, {
    status: reply && typeof reply === "object" && "error" in reply ? 502 : 200,
  });
}
