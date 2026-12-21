import { randomUUID } from "node:crypto";
import type { run, RunResult } from "../../../../src/adapters/process/process";
import proxyScript from "../../../executor/egress-proxy.js.txt" with { type: "text" };

const EGRESS_DIRECTORY = "/run/codebun-egress";
const SOCKET_PATH = `${EGRESS_DIRECTORY}/proxy.sock`;
const CONTAINER_USER_ID = 65534;
const IMAGE_REFERENCE = /^[a-z0-9][a-z0-9_.\/:@-]*$/i;
const CONTAINER_LIFETIME_SECONDS = 31 * 60;
const COMMAND_TIMEOUT_MS = 15_000;
const READINESS_TIMEOUT_MS = 5_000;
const READINESS_PROBE_TIMEOUT_MS = 1_000;
const VOLUME_RELEASE_TIMEOUT_MS = 10_000;
const RETRY_INTERVAL_MS = 100;
const MAX_COMMAND_OUTPUT = 4096;
const VOLUME_MISSING = 1;
const VOLUME_IN_USE = 2;

const HOSTS_BY_ENGINE = {
  codex: ["api.openai.com", "auth.openai.com", "chatgpt.com"],
  claude: ["api.anthropic.com", "claude.ai", "platform.claude.com"],
  opencode: ["opencode.ai", "models.dev"],
};

const SOCKET_PROBE = `
import { connect } from "node:net";
const probe = connect(${JSON.stringify(SOCKET_PATH)});
probe.once("connect", () => probe.destroy());
probe.once("error", () => process.exit(1));
`;

export async function startManagedEgress(
  engine: string,
  execute: typeof run,
  signal: AbortSignal,
  image: string,
): Promise<{ args: string[]; close(): Promise<void> }> {
  signal.throwIfAborted();
  if (!Object.hasOwn(HOSTS_BY_ENGINE, engine))
    throw new Error(`Saída isolada indisponível para "${engine}"`);
  if (!IMAGE_REFERENCE.test(image))
    throw new Error("Saída isolada requer uma referência a uma imagem local");
  await requireRootlessPodman(execute, signal);

  const resourceName = `codebun-egress-${randomUUID()}`;
  const { close, watchAbort } = createEgressCleanup(
    execute,
    resourceName,
    signal,
  );
  const hosts = HOSTS_BY_ENGINE[engine as keyof typeof HOSTS_BY_ENGINE];
  try {
    await createEgressVolume(execute, resourceName);
    signal.throwIfAborted();
    await launchEgressProxy(execute, { resourceName, image, hosts });
    await waitForEgressProxy(execute, resourceName, signal);
    signal.throwIfAborted();
  } catch (startupError) {
    await close().catch((cleanupError: unknown) => {
      throw new AggregateError(
        [startupError, cleanupError],
        "Falha ao iniciar e limpar a saída isolada",
      );
    });
    throw startupError;
  }

  watchAbort();
  return {
    args: [
      "--network=none",
      `--env=CODEBUN_EGRESS_SOCKET=${SOCKET_PATH}`,
      `--volume=${resourceName}:${EGRESS_DIRECTORY}:ro,nocopy,z`,
    ],
    close,
  };
}

async function requireRootlessPodman(execute: typeof run, signal: AbortSignal) {
  const rootless = await execute(
    ["podman", "info", "--format", "{{.Host.Security.Rootless}}"],
    { signal, timeoutMs: COMMAND_TIMEOUT_MS, maxOutput: MAX_COMMAND_OUTPUT },
  );
  signal.throwIfAborted();
  if (
    !didPodmanSucceed(rootless) ||
    rootless.stdout.toString().trim() !== "true"
  )
    throw new Error("Saída isolada requer Podman rootless");
}

async function createEgressVolume(execute: typeof run, resourceName: string) {
  const volume = await execute(
    [
      "podman",
      "volume",
      "create",
      "--driver=local",
      `--uid=${CONTAINER_USER_ID}`,
      `--gid=${CONTAINER_USER_ID}`,
      resourceName,
    ],
    { timeoutMs: COMMAND_TIMEOUT_MS, maxOutput: MAX_COMMAND_OUTPUT },
  );
  if (!didPodmanSucceed(volume))
    throw new Error("Falha ao criar o volume da saída isolada");
}

async function launchEgressProxy(
  execute: typeof run,
  {
    resourceName,
    image,
    hosts,
  }: { resourceName: string; image: string; hosts: string[] },
) {
  const startProxy = `startProxy(${JSON.stringify({ socketPath: SOCKET_PATH, hosts })});`;
  const sidecar = await execute(
    [
      "podman",
      "run",
      "--detach",
      "--rm",
      `--name=${resourceName}`,
      "--pull=never",
      `--timeout=${CONTAINER_LIFETIME_SECONDS}`,
      "--network=pasta:--no-map-gw,--ipv4-only",
      "--http-proxy=false",
      "--env-host=false",
      "--unsetenv-all",
      "--env=PATH=/usr/local/bin:/usr/bin:/bin",
      "--read-only",
      "--read-only-tmpfs=false",
      "--image-volume=ignore",
      "--default-mounts-file=/dev/null",
      "--workdir=/",
      `--user=${CONTAINER_USER_ID}:${CONTAINER_USER_ID}`,
      "--cap-drop=all",
      "--security-opt=no-new-privileges",
      "--cpus=0.5",
      "--memory=96m",
      "--memory-swap=96m",
      "--pids-limit=32",
      "--log-driver=none",
      "--no-healthcheck",
      `--volume=${resourceName}:${EGRESS_DIRECTORY}:rw,nocopy,z`,
      "--entrypoint",
      "bun",
      image,
      "-e",
      `${proxyScript}\n${startProxy}`,
    ],
    { timeoutMs: COMMAND_TIMEOUT_MS, maxOutput: MAX_COMMAND_OUTPUT },
  );
  if (!didPodmanSucceed(sidecar))
    throw new Error(
      `Falha ao iniciar o proxy da saída isolada (${sidecar.stderr.trim()})`,
    );
}

async function waitForEgressProxy(
  execute: typeof run,
  resourceName: string,
  signal: AbortSignal,
) {
  const deadline = performance.now() + READINESS_TIMEOUT_MS;
  do {
    signal.throwIfAborted();
    const probe = await execute(
      ["podman", "exec", resourceName, "bun", "-e", SOCKET_PROBE],
      {
        signal,
        timeoutMs: READINESS_PROBE_TIMEOUT_MS,
        maxOutput: MAX_COMMAND_OUTPUT,
      },
    );
    if (didPodmanSucceed(probe)) return;
    await Bun.sleep(RETRY_INTERVAL_MS);
  } while (performance.now() < deadline);
  signal.throwIfAborted();
  throw new Error("O socket da saída isolada não ficou disponível");
}

function createEgressCleanup(
  execute: typeof run,
  resourceName: string,
  signal: AbortSignal,
) {
  let removal: Promise<void> | undefined;
  const close = () => {
    signal.removeEventListener("abort", closeOnAbort);
    removal ??= removeEgressResources(execute, resourceName).catch(
      (error: unknown) => {
        removal = undefined;
        throw error;
      },
    );
    return removal;
  };
  const closeOnAbort = () => {
    void close().catch(() => undefined);
  };
  const watchAbort = () =>
    signal.addEventListener("abort", closeOnAbort, { once: true });
  return { close, watchAbort };
}

async function removeEgressResources(
  execute: typeof run,
  resourceName: string,
) {
  const failures: unknown[] = [];
  await removeEgressContainer(execute, resourceName).catch((error: unknown) =>
    failures.push(error),
  );
  await removeExecutorVolume(execute, resourceName).catch((error: unknown) =>
    failures.push(error),
  );
  if (failures.length)
    throw new AggregateError(
      failures,
      `Falha ao limpar a saída isolada (${resourceName})`,
    );
}

async function removeEgressContainer(
  execute: typeof run,
  resourceName: string,
) {
  const removal = await execute(
    ["podman", "rm", "--force", "--ignore", "--time=0", resourceName],
    { timeoutMs: COMMAND_TIMEOUT_MS, maxOutput: MAX_COMMAND_OUTPUT },
  );
  if (!didPodmanSucceed(removal))
    throw new Error(`Falha ao remover o contêiner (${removal.stderr.trim()})`);
}

export async function removeExecutorVolume(
  execute: typeof run,
  resourceName: string,
) {
  const deadline = performance.now() + VOLUME_RELEASE_TIMEOUT_MS;
  do {
    const removal = await execute(["podman", "volume", "rm", resourceName], {
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxOutput: MAX_COMMAND_OUTPUT,
    });
    if (didPodmanSucceed(removal, VOLUME_MISSING)) return;
    if (
      !didPodmanSucceed(removal, VOLUME_IN_USE) ||
      performance.now() >= deadline
    )
      throw new Error(`Falha ao remover o volume (${removal.stderr.trim()})`);
    await Bun.sleep(RETRY_INTERVAL_MS);
  } while (true);
}

function didPodmanSucceed(command: RunResult, acceptedCode = 0) {
  return (
    !command.timedOut &&
    !command.truncated &&
    (command.code === 0 || command.code === acceptedCode)
  );
}
