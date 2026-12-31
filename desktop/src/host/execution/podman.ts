import { resumePodmanMachine, runExecutorPodman } from "./podman-platform";
import { fitExecutorLimits } from "./executor-capacity";
import { executorVault, stageJobCredential } from "./executor-credentials";
import { startManagedEgress } from "./egress";
import { type ExecutionJob, type ExecutionReply } from "./job";
import { ExecutorSetupError } from "./executor-setup-error";
import { type ExecutorConfig, readExecutorConfig } from "./executor-config";
import { runJobContainer } from "./job-container";
export { buildRunArguments } from "./run-arguments";
export { networkKey } from "./run-arguments";
export { removeContainer } from "./job-container";
export { CONFIG_FILE, type ExecutorConfig, readExecutorConfig, validateExecutorConfig, isAccountVolume, isAdministratorNetworkName } from "./executor-config";
export { ExecutorSetupError } from "./executor-setup-error";

export async function runIsolatedJob(
  job: ExecutionJob,
  directory: string,
  signal: AbortSignal,
): Promise<ExecutionReply> {
  const config = await readExecutorConfig(directory);
  if (
    config.managed?.includes(job.engine) &&
    (process.platform === "win32" || process.platform === "darwin")
  ) {
    signal.throwIfAborted();
    const machine = await resumePodmanMachine();
    if (machine.status !== "available")
      throw new ExecutorSetupError("Execução isolada: Podman indisponível");
  }
  return runConfiguredJob(job, config, signal);
}

export async function runConfiguredJob(
  job: ExecutionJob & { healthCheck?: boolean },
  config: ExecutorConfig,
  signal: AbortSignal,
  vault: Pick<typeof executorVault, "read"> = executorVault,
): Promise<ExecutionReply> {
  const managed = config.managed?.includes(job.engine);
  const account = managed && config.accounts?.[job.engine];
  if (
    managed &&
    !job.healthCheck &&
    (!job.limits.internet ||
      !job.limits.credentials ||
      (!account && !config.secrets[job.engine]))
  )
    throw new ExecutorSetupError(
      "Execução isolada: credenciais negadas; autorize Internet e credenciais para este agente",
    );
  if (
    managed &&
    !job.healthCheck &&
    job.engine === "opencode" &&
    !/^opencode\/[^\s]+$/.test(job.model ?? "")
  )
    throw new ExecutorSetupError(
      "Execução isolada: selecione um modelo opencode/<modelo>",
    );
  if (managed) {
    const limits = await fitExecutorLimits(job.limits, runExecutorPodman);
    job = { ...job, limits: { ...job.limits, ...limits, lan: false } };
  }
  const gateway = managed
    ? await startManagedEgress(
        job.engine,
        runExecutorPodman,
        signal,
        config.images[job.engine]!,
      ).catch((cause) => {
        throw new ExecutorSetupError(
          "Execução isolada: conexão protegida indisponível",
          { cause },
        );
      })
    : undefined;
  try {
    if (!managed || job.healthCheck || account)
      return await runJobContainer(job, config, signal, gateway?.args);
    const staged = await stageJobCredential(
      config.secrets[job.engine]!,
      runExecutorPodman,
      signal,
      vault,
    ).catch((cause) => {
      throw new ExecutorSetupError(
        "Execução isolada: credenciais negadas; confira o cofre do sistema",
        { cause },
      );
    });
    try {
      return await runJobContainer(
        job,
        { ...config, secrets: { [job.engine]: staged.name } },
        signal,
        gateway?.args,
      );
    } finally {
      await staged.remove();
    }
  } finally {
    await gateway?.close();
  }
}
