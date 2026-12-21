import { jobContainerName } from "./desktop-capture";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resumePodmanMachine, runExecutorPodman } from "./podman-platform";
import { fitExecutorLimits } from "./executor-capacity";
import { executorVault, stageJobCredential } from "./executor-credentials";
import { startManagedEgress } from "./egress";
import type { RunOptions } from "../../../../src/adapters/process/process";
import { replySchema, type ExecutionJob, type ExecutionReply } from "./job";
import { OutcomeUnknownError } from "../../../../src/domain/types";

export class ExecutorSetupError extends Error {}

export const CONFIG_FILE = "executor.json";
const NETWORK_KEYS = ["internetNetwork", "lanNetwork", "fullNetwork"] as const;
const CONFIG_KEYS: string[] = [
  "runtime",
  "images",
  "secrets",
  "managed",
  "accounts",
  "previousImages",
  ...NETWORK_KEYS,
];
const UNRESTRICTED_NETWORKS = [
  "host",
  "bridge",
  "podman",
  "pasta",
  "slirp4netns",
  "private",
  "default",
  "none",
];
const PODMAN_OBJECT_NAME = /^[a-z0-9][a-z0-9_.-]*$/i;
const IMAGE_REFERENCE = /^[a-z0-9][a-z0-9_.\/:@-]*$/i;
const CREDENTIAL_REJECTED = 77;
const CONTAINER_USER_ID = 65534;
const MAX_CONTAINER_PROCESSES = 512;
const MIB_PER_GIB = 1024;
const MAX_JOB_SECONDS = 30 * 60;
const MAX_REPLY_BYTES = 32 * 1024 * 1024;
const REMOVAL_TIMEOUT_MS = 30_000;
const CONTAINER_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface ExecutorConfig {
  runtime: "krun" | "crun";
  images: Record<string, string>;
  managed?: string[];
  accounts?: Record<string, string>;
  previousImages?: Record<string, string>;
  internetNetwork?: string;
  lanNetwork?: string;
  fullNetwork?: string;
  secrets: Record<string, string>;
}

async function runPodman(argv: string[], options: RunOptions) {
  try {
    return await runExecutorPodman(argv, options);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT")
      throw new ExecutorSetupError("Execução isolada: Podman indisponível", {
        cause,
      });
    throw cause;
  }
}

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

async function runJobContainer(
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
    const finished = await runPodman(argv, {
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

async function inspectResource(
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

function buildResourceArguments({ cpu, memoryMiB, diskGiB }: ExecutionJob["limits"]) {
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

function selectNetwork(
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

async function credentialArguments(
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

export async function readExecutorConfig(
  directory: string,
): Promise<ExecutorConfig> {
  const path = join(directory, CONFIG_FILE);
  const text = await readFile(path, "utf8").catch((cause) => {
    throw new ExecutorSetupError(
      `Execução isolada não configurada: não foi possível ler ${path}`,
      { cause },
    );
  });
  let declared: unknown;
  try {
    declared = JSON.parse(text);
  } catch {
    throw new ExecutorSetupError(
      `${path} inválido: verifique a sintaxe do JSON`,
    );
  }
  return validateExecutorConfig(declared, path);
}

export function validateExecutorConfig(
  declared: unknown,
  path: string,
): ExecutorConfig {
  const invalid = (reason: string) =>
    new ExecutorSetupError(`${path} inválido: ${reason}`);
  if (!isPlainObject(declared)) throw invalid("esperado um objeto JSON");
  const unknownKey = Object.keys(declared).find(
    (key) => !CONFIG_KEYS.includes(key),
  );
  if (unknownKey !== undefined)
    throw invalid(`chave desconhecida "${unknownKey}"`);
  const {
    runtime = "krun",
    images,
    internetNetwork,
    lanNetwork,
    fullNetwork,
    secrets = {},
    managed,
    accounts,
    previousImages,
  } = declared;
  if (runtime !== "krun" && runtime !== "crun")
    throw invalid('"runtime" deve ser "krun" ou "crun"');
  if (!isNameMap(images, IMAGE_REFERENCE))
    throw invalid('"images" deve mapear engine para imagem local');
  if (!isNameMap(secrets, PODMAN_OBJECT_NAME))
    throw invalid('"secrets" deve mapear engine para nome de secret');
  if (
    managed !== undefined &&
    (!Array.isArray(managed) ||
      managed.some(
        (engine) =>
          typeof engine !== "string" ||
          !/^[a-z][a-z0-9-]*$/.test(engine) ||
          !/^(sha256:)?[a-f0-9]{64}$/.test(images[engine] ?? "") ||
          ((!accounts || Object.hasOwn(secrets, engine)) &&
            !secrets[engine]?.startsWith(`codebun-managed-${engine}-`)),
      ))
  )
    throw invalid('"managed" exige imagens fixadas e credenciais dedicadas');
  if (
    accounts !== undefined &&
    (!isNameMap(accounts, PODMAN_OBJECT_NAME) ||
      Object.entries(accounts).some(
        ([engine, name]) => !isAccountVolume(engine, name),
      ))
  )
    throw invalid('"accounts" exige volumes de conta isolados');
  if (
    previousImages !== undefined &&
    (!isNameMap(previousImages, /^(sha256:)?[a-f0-9]{64}$/) ||
      Object.keys(previousImages).some((engine) => !managed?.includes(engine)))
  )
    throw invalid('"previousImages" exige imagens gerenciadas com ID fixo');
  const unsafeKey = NETWORK_KEYS.find(
    (key) =>
      declared[key] !== undefined && !isAdministratorNetworkName(declared[key]),
  );
  if (unsafeKey)
    throw invalid(`"${unsafeKey}" deve ser uma rede própria do administrador`);
  return {
    runtime,
    images,
    ...(managed ? { managed } : {}),
    ...(accounts ? { accounts } : {}),
    ...(previousImages ? { previousImages } : {}),
    internetNetwork: internetNetwork as string | undefined,
    lanNetwork: lanNetwork as string | undefined,
    fullNetwork: fullNetwork as string | undefined,
    secrets,
  };
}

export function isAccountVolume(engine: string, name: string) {
  const prefix = `codebun-account-${engine}-`;
  return (
    /^[a-z][a-z0-9-]*$/.test(engine) &&
    name.startsWith(prefix) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
      name.slice(prefix.length),
    )
  );
}

function isPlainObject(
  candidate: unknown,
): candidate is Record<string, unknown> {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate)
  );
}

function isNameMap(
  candidate: unknown,
  allowedName: RegExp,
): candidate is Record<string, string> {
  return (
    isPlainObject(candidate) &&
    Object.values(candidate).every(
      (name) => typeof name === "string" && allowedName.test(name),
    )
  );
}

export function isAdministratorNetworkName(
  candidate: unknown,
): candidate is string {
  return (
    typeof candidate === "string" &&
    PODMAN_OBJECT_NAME.test(candidate) &&
    !UNRESTRICTED_NETWORKS.includes(candidate)
  );
}

function parseReply(output: string, isReadOnly: boolean): ExecutionReply {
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
