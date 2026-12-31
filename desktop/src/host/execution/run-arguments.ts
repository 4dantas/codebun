import { type ExecutionJob } from "./job";
import { ExecutorSetupError } from "./executor-setup-error";
import { type ExecutorConfig } from "./executor-config";
import { runPodman } from "./run-podman";
import { CONFIG_FILE, PODMAN_OBJECT_NAME, isAccountVolume } from "./executor-config";

export const VIRTUALIZATION_DEVICE = "/dev/kvm";

export const CONTAINER_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export async function inspectResource(
  kind: "secret" | "network",
  name: string,
  signal: AbortSignal,
) {
  const format =
    kind === "secret" ? "{{.Spec.Name}} {{.ID}}" : "{{.Name}} {{.ID}}";
  const inspected = await runPodman(
    ["podman", kind, "inspect", "--format", format, name],
    { signal },
  );
  const [actualName, identifier] = inspected.stdout
    .toString()
    .trim()
    .split(" ");
  if (
    inspected.code !== 0 ||
    actualName !== name ||
    !identifier ||
    !PODMAN_OBJECT_NAME.test(identifier)
  )
    throw new ExecutorSetupError(
      `Recurso Podman indisponível (${kind} ${name})`,
    );
  return identifier;
}

export function buildResourceArguments({ cpu, memoryMiB, diskGiB }: ExecutionJob["limits"]) {
  for (const limit of [cpu, memoryMiB, diskGiB]) {
    if (limit !== null && (!Number.isFinite(limit) || limit <= 0))
      throw new Error(
        "Execução isolada: limites de CPU, memória e disco devem ser positivos",
      );
  }
  const size = diskGiB === null ? "0" : `${Math.ceil(diskGiB * MIB_PER_GIB)}m`;
  const resources = [`--tmpfs=/work:rw,nosuid,nodev,mode=1777,size=${size}`];
  if (cpu !== null) resources.push(`--cpus=${cpu}`);
  if (memoryMiB !== null) {
    const memory = `${Math.ceil(memoryMiB)}m`;
    resources.push(`--memory=${memory}`, `--memory-swap=${memory}`);
  }
  return resources;
}

export function selectNetwork(
  { internet, lan }: ExecutionJob["limits"],
  config: ExecutorConfig,
): string {
  if (!internet && !lan) return "none";
  const key = networkKey({ internet, lan });
  const network = config[key];
  if (!network) {
    const denied = !lan
      ? "internet negada"
      : internet
        ? "internet e LAN negadas"
        : "LAN negada";
    throw new ExecutorSetupError(
      `Execução isolada: ${denied}; o administrador precisa definir "${key}" em ${CONFIG_FILE}`,
    );
  }
  return network;
}

export function networkKey({
  internet,
  lan,
}: Pick<ExecutionJob["limits"], "internet" | "lan">) {
  return !lan ? "internetNetwork" : internet ? "fullNetwork" : "lanNetwork";
}

export async function credentialArguments(
  job: ExecutionJob,
  config: ExecutorConfig,
  signal: AbortSignal,
) {
  if (!job.limits.credentials) return [];
  const volume =
    config.managed?.includes(job.engine) && config.accounts?.[job.engine];
  if (volume) {
    if (!isAccountVolume(job.engine, volume))
      throw new ExecutorSetupError("Execução isolada: credenciais negadas");
    const exists = await runPodman(["podman", "volume", "exists", volume], {
      signal,
    });
    if (exists.code !== 0 || exists.timedOut)
      throw new ExecutorSetupError("Execução isolada: credenciais negadas");
    return [
      `--volume=${volume}:/run/codebun-account:rw,nocopy,z`,
      `--env=CODEBUN_ACCOUNT=${job.engine}`,
    ];
  }
  const secretName = Object.hasOwn(config.secrets, job.engine)
    ? config.secrets[job.engine]
    : undefined;
  if (!secretName) {
    throw new ExecutorSetupError(
      `Execução isolada: credenciais negadas; nenhum secret Podman liberado para "${job.engine}" em ${CONFIG_FILE}`,
    );
  }
  const secretId = await inspectResource("secret", secretName, signal);
  return [
    `--secret=${secretId},type=mount,target=engine-credentials,mode=0400,uid=${CONTAINER_USER_ID},gid=${CONTAINER_USER_ID}`,
  ];
}

export const CONTAINER_USER_ID = 65534;

export const MAX_CONTAINER_PROCESSES = 512;

export const MIB_PER_GIB = 1024;

export const MAX_JOB_SECONDS = 30 * 60;

export async function buildRunArguments(
  job: ExecutionJob & { healthCheck?: boolean },
  config: ExecutorConfig,
  {
    containerName,
    signal,
    networkArguments,
    login,
  }: {
    containerName: string;
    signal: AbortSignal;
    networkArguments?: string[];
    login?: boolean;
  },
) {
  const image = Object.hasOwn(config.images, job.engine)
    ? config.images[job.engine]
    : undefined;
  if (!image)
    throw new ExecutorSetupError(
      `Execução isolada: nenhuma imagem confiável configurada para "${job.engine}"`,
    );
  const resources = buildResourceArguments(job.limits);
  const network = networkArguments ? "none" : selectNetwork(job.limits, config);
  if (network !== "none") await inspectResource("network", network, signal);
  return [
    "podman",
    login ? "create" : "run",
    `--runtime=${config.runtime}`,
    `--name=${containerName}`,
    "--rm",
    "--interactive",
    ...(login ? ["--tty"] : []),
    "--pull=never",
    `--timeout=${MAX_JOB_SECONDS}`,
    "--log-driver=none",
    "--read-only",
    "--read-only-tmpfs=false",
    ...(config.runtime === "krun" ? [`--device=${VIRTUALIZATION_DEVICE}`] : []),
    "--image-volume=ignore",
    ...resources,
    ...(job.displayId
      ? ["--tmpfs=/tmp:rw,nosuid,nodev,noexec,notmpcopyup,mode=1777,size=8m"]
      : []),
    "--workdir=/work",
    `--user=${CONTAINER_USER_ID}:${CONTAINER_USER_ID}`,
    "--cap-drop=all",
    "--security-opt=no-new-privileges",
    `--pids-limit=${MAX_CONTAINER_PROCESSES}`,
    "--http-proxy=false",
    "--unsetenv-all",
    `--env=PATH=${CONTAINER_PATH}`,
    "--env=HOME=/work",
    "--env=TMPDIR=/work",
    ...(networkArguments ?? [`--network=${network}`]),
    ...(job.healthCheck ? [] : await credentialArguments(job, config, signal)),
    image,
    ...(login ? ["--login", job.engine] : []),
  ];
}
