import { jobContainerName } from "./desktop-capture";
import type { RunOptions } from "../../../../src/adapters/process/process";
import { replySchema, type ExecutionJob, type ExecutionReply } from "./job";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { runLiveJobProcess } from "./live-job-process";
import { ExecutorSetupError } from "./executor-setup-error";
import { type ExecutorConfig } from "./executor-config";
import { buildRunArguments } from "./podman";
import { runPodman } from "./run-podman";
import { MAX_JOB_SECONDS } from "./run-arguments";
export { CONTAINER_USER_ID, MAX_CONTAINER_PROCESSES, MIB_PER_GIB, MAX_JOB_SECONDS } from "./run-arguments";
export { runPodman } from "./run-podman";

export const CREDENTIAL_REJECTED = 77;

export const MAX_REPLY_BYTES = 32 * 1024 * 1024;

export const IMAGE_INSPECTION_TIMEOUT_MS = 5000;

export const LIVE_IMAGE_FORMAT =
  '{{.Id}} {{index .Labels "org.codebun.executor.live-stdio"}}';

export const LIVE_IMAGE = /^((?:sha256:)?[a-f0-9]{64}) 1$/;

export const REMOVAL_TIMEOUT_MS = 30_000;

export async function runJobContainer(
  job: ExecutionJob,
  config: ExecutorConfig,
  signal: AbortSignal,
  networkArguments?: string[],
) {
  const containerName = jobContainerName(job.displayId);
  const argv = await buildRunArguments(job, config, {
    containerName,
    signal,
    networkArguments,
  });
  signal.throwIfAborted();
  try {
    const finished = await executeContainer(argv, job.displayId, {
      input: JSON.stringify(
        job.displayId ? { ...job, displayId: undefined, live: true } : job,
      ),
      signal,
      timeoutMs: MAX_JOB_SECONDS * 1000,
      maxOutput: MAX_REPLY_BYTES,
    });
    if (finished.timedOut)
      throw new Error("Execução isolada: tempo limite excedido");
    if (finished.truncated)
      throw new Error("Execução isolada: resposta grande demais");
    if (
      finished.code === CREDENTIAL_REJECTED &&
      config.managed?.includes(job.engine)
    )
      throw new ExecutorSetupError(
        "Execução isolada: credenciais negadas; o provedor recusou a chave",
      );
    if (finished.code !== 0) {
      const reason = job.limits.credentials
        ? ""
        : ` ${finished.stderr.trim().slice(-2000)}`;
      const Failure = finished.code === 125 ? ExecutorSetupError : Error;
      throw new Failure(
        `Execução isolada falhou (${config.runtime}, código ${finished.code}).${reason}`,
      );
    }
    return parseReply(finished.stdout.toString(), job.readOnly);
  } finally {
    await removeContainer(containerName).catch(() => {});
  }
}

export async function executeContainer(
  argv: string[],
  screen: string | undefined,
  options: RunOptions,
) {
  if (!screen) return runPodman(argv, options);
  const image = argv.at(-1)!;
  const inspection = await runPodman(
    ["podman", "image", "inspect", "--format", LIVE_IMAGE_FORMAT, image],
    { signal: options.signal, timeoutMs: IMAGE_INSPECTION_TIMEOUT_MS },
  );
  const liveImage =
    inspection.code === 0 && !inspection.timedOut && !inspection.truncated
      ? LIVE_IMAGE.exec(inspection.stdout.toString().trim())?.[1]
      : undefined;
  if (!liveImage) return runPodman(argv, options);
  return runPodman(
    [...argv.slice(0, -1), liveImage, "--live-stdio"],
    options,
    (command, settings = {}) => runLiveJobProcess(screen, command, settings),
  );
}

export async function removeContainer(containerName: string) {
  const removal = await runPodman(
    ["podman", "rm", "--force", "--ignore", "--time=0", containerName],
    {
      timeoutMs: REMOVAL_TIMEOUT_MS,
    },
  );
  if (removal.code !== 0) {
    throw new Error(
      `Execução isolada: não foi possível remover o contêiner ${containerName}: ${removal.stderr.trim()}`,
    );
  }
}

export function parseReply(output: string, isReadOnly: boolean): ExecutionReply {
  let reply: unknown;
  try {
    reply = JSON.parse(output);
  } catch (cause) {
    throw new OutcomeUnknownError(
      "Execução isolada: a imagem não retornou JSON válido",
      {
        cause,
      },
    );
  }
  const parsed = replySchema.safeParse(reply);
  if (!parsed.success) {
    throw new OutcomeUnknownError(
      "Execução isolada: a resposta da imagem está fora do contrato",
      {
        cause: parsed.error,
      },
    );
  }
  const { patch, ...answer } = parsed.data;
  if (isReadOnly || !patch) return answer;
  if (!patch.startsWith("diff --git ")) {
    throw new OutcomeUnknownError(
      "Execução isolada: o patch não é um diff git unificado",
    );
  }
  return { ...answer, patch };
}
