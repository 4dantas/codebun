import { recordOperation, startRecordedOperation } from "./recorded-operation";
import { sendReply, type InputLines } from "./worker-io";
import { workerProblem } from "./failure";
import {
  prepareAccountLogin,
  type AccountLogin,
} from "../execution/account-container";
import { prepareAgentImage } from "../execution/agent-images";
import { runConfiguredJob, validateExecutorConfig } from "../execution/podman";
import {
  resumePodmanMachine,
  runExecutorPodman,
} from "../execution/podman-platform";
import type { MachineRequest } from "./requests";

async function serveExecution(
  request: Extract<MachineRequest, { action: "execute" }>,
  signal: AbortSignal,
) {
  const { job, image, runtime, apiKey, account } = request;
  const { engine } = job;
  if (
    process.platform === "darwin" &&
    (await resumePodmanMachine()).status !== "available"
  )
    throw new Error("Podman unavailable");
  const config = validateExecutorConfig(
    {
      runtime,
      images: { [engine]: image },
      managed: [engine],
      ...(account
        ? { accounts: { [engine]: account } }
        : { secrets: { [engine]: "codebun-managed-" + engine + "-ssh" } }),
    },
    "ssh",
  );
  return runConfiguredJob(job, config, signal, {
    read: async () => apiKey ?? null,
  });
}

export function runRecordedTask(
  request: Extract<MachineRequest, { action: "execute" }> & { receipt: string },
) {
  return recordOperation(
    request.receipt,
    (signal) => serveExecution(request, signal),
    workerProblem,
  );
}

async function serveLogin(
  login: AccountLogin,
  lines: InputLines,
  signal: AbortSignal,
) {
  const session = await prepareAccountLogin(login, signal);
  let keep = false;
  let closed = false;
  try {
    await sendReply({ ready: true, platform: process.platform });
    const reply = await lines.next();
    keep = !reply.done && JSON.parse(reply.value).keep === true;
    await session.close(keep);
    closed = true;
    await sendReply({ closed: true });
    if (!keep) return;
    const finalize = await lines.next();
    if (finalize.done) return;
    const decision = JSON.parse(finalize.value);
    if (decision.retire === true) {
      await session.retirePrevious();
      await sendReply({ retired: true });
    } else if (decision.discard === true) {
      await session.discardCreated();
      await sendReply({ retired: false });
    }
  } catch (failure) {
    if (!closed) await session.close(false).catch(() => undefined);
    throw failure;
  }
}

export async function serveMachine(lines: InputLines, bundle: Buffer) {
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  process.once("SIGTERM", abort);
  process.once("SIGHUP", abort);
  try {
    const line = await lines.next();
    if (line.done) return;
    const request = JSON.parse(line.value) as MachineRequest;
    if (request.action === "login")
      return await serveLogin(request.login, lines, lifetime.signal);
    if (request.action === "execute" && request.receipt)
      return await sendReply(
        await startRecordedOperation(request.receipt, request, bundle),
      );
    void lines.next().then(abort, abort);
    if (request.action === "image")
      return await sendReply({
        image: await prepareAgentImage(request.engines, runExecutorPodman),
      });
    if (request.action === "execute")
      return await sendReply(await serveExecution(request, lifetime.signal));
    throw new Error("Invalid execution request");
  } catch (failure) {
    if (!lifetime.signal.aborted) await sendReply(workerProblem(failure));
  } finally {
    process.off("SIGTERM", abort);
    process.off("SIGHUP", abort);
  }
}
