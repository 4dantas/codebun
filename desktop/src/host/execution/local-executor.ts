import { createHash } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../../../../src/adapters/mcp/write-atomic";
import { executorVault } from "./executor-credentials";
import {
  availableRuntimes,
  queryPodman,
  type PodmanQuery,
} from "./podman-query";
export { availableRuntimes, queryPodman } from "./podman-query";
import { isThisComputer } from "../../contracts/local-executor";
import type {
  EnvironmentContext,
  ExecutorSetupRequest,
  ExecutorContext,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import { isEngine, providerEngine } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import {
  CONFIG_FILE,
  type ExecutorConfig,
  isAdministratorNetworkName,
  networkKey,
  readExecutorConfig,
  validateExecutorConfig,
} from "./podman";
import {
  configurationRoot,
  executionPolicy,
  localExecutorDirectory,
} from "./preferences";
import { readExecutionSettings } from "../../../../src/application/execution-settings";
import { Store } from "../../../../src/adapters/storage/store";
import { CODEX_IMAGE } from "./codex-image";

const pendingChanges = new Set<string>();
export function environmentContext(
  core: DesktopSession,
  remoteOrNamedTarget?: string,
  localSetup = false,
): EnvironmentContext {
  const {
    cpu,
    memoryMiB,
    diskGiB,
    internet,
    lan,
    credentials,
    target,
    mode,
    remoteTargets,
  } = executionPolicy(core);
  const matchesTarget = remoteOrNamedTarget
    ? remoteTargets.includes(remoteOrNamedTarget) ||
      target === remoteOrNamedTarget
    : mode === "isolated" && isThisComputer(target);
  if (!localSetup && (mode === "standard" || !matchesTarget))
    throw new Error(t("execution.notSelected"));
  return {
    ...(remoteOrNamedTarget ? { target: remoteOrNamedTarget } : {}),
    ...(localSetup ? { localSetupFor: target } : {}),
    projectId: core.conversation.workspace.id,
    conversationId: core.conversation.id,
    cpu,
    memoryMiB,
    diskGiB,
    internet,
    lan,
    credentials,
  };
}

export function localSetupContext(
  core: DesktopSession,
  expected: EnvironmentContext,
) {
  localExecutorDirectory(expected.target);
  return environmentContext(
    core,
    expected.target,
    expected.localSetupFor !== undefined,
  );
}

export function executorContext(
  core: DesktopSession,
  engine: string = core.main.engine,
  target?: string,
  localSetup = false,
): ExecutorContext {
  localExecutorDirectory(target);
  if (!isEngine(engine)) throw new Error(t("execution.agentUnavailable"));
  const provider = providerEngine(engine);
  const available = [core.main.engine, ...core.availableEngines()];
  if (!available.some((candidate) => providerEngine(candidate) === provider))
    throw new Error(t("execution.agentUnavailable"));
  return {
    ...environmentContext(core, target, localSetup),
    engine: provider,
  };
}

export function installationContext(
  statePath: string,
  expected: EnvironmentContext,
) {
  const { projectId, conversationId } = expected;
  return (): EnvironmentContext => {
    const store = new Store(statePath);
    try {
      const { effective } = readExecutionSettings(
        store,
        projectId,
        conversationId,
        [],
      );
      return { ...expected, internet: effective.internet };
    } finally {
      store.close();
    }
  };
}

export function configurationRevision(config: ExecutorConfig) {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function compatibleImages(images: string[], engine: string) {
  const named = images
    .filter(
      (image) =>
        !image.includes("<none>") &&
        image !== CODEX_IMAGE &&
        !/^localhost\/codebun-[a-z]+:[0-9a-f]{64}$/.test(image),
    )
    .sort();
  if (engine === "codex" && images.includes(CODEX_IMAGE))
    named.unshift(CODEX_IMAGE);
  return named;
}

async function listChoices(
  context: ExecutorContext,
  query: PodmanQuery,
  config?: ExecutorConfig,
): Promise<LocalExecutorReport> {
  const needsImage = !config || !Object.hasOwn(config.images, context.engine);
  const needsNetwork =
    (context.internet || context.lan) && !config?.[networkKey(context)];
  const needsSecret =
    context.credentials &&
    (!config || !Object.hasOwn(config.secrets, context.engine));
  const [runtimes, images, networks, secrets] = await Promise.all([
    availableRuntimes(query),
    needsImage ? query(["images", "--format", "{{.Repository}}:{{.Tag}}"]) : [],
    needsNetwork ? query(["network", "ls", "--format", "{{.Name}}"]) : [],
    needsSecret ? query(["secret", "ls", "--format", "{{.Name}}"]) : [],
  ]);
  if (!images || !networks || !secrets) return { status: "podman" };
  if (!runtimes.length || (config && !runtimes.includes(config.runtime)))
    return { status: "runtime" };
  return {
    status: "missing",
    ...(config ? { revision: configurationRevision(config) } : { runtimes }),
    ...(needsImage ? { images: compatibleImages(images, context.engine) } : {}),
    ...(needsNetwork
      ? { networks: networks.filter(isAdministratorNetworkName).sort() }
      : {}),
    ...(needsSecret
      ? {
          secrets: secrets
            .filter((name) => !name.startsWith("codebun-managed-"))
            .sort(),
        }
      : {}),
  };
}

async function checkResources(
  context: ExecutorContext,
  config: ExecutorConfig,
  query: PodmanQuery,
  vault = executorVault,
): Promise<LocalExecutorReport> {
  const { engine, credentials, internet, lan } = context;
  const image = Object.hasOwn(config.images, engine) && config.images[engine];
  let missing = !image;
  if (
    image &&
    ((image === CODEX_IMAGE && engine !== "codex") ||
      !(await query(["image", "exists", image])))
  )
    return { status: "image" };
  const managed = config.managed?.includes(engine);
  if ((managed || image === CODEX_IMAGE) && (!credentials || !internet))
    return { status: "permissions" };
  if (!managed && (internet || lan)) {
    const network = config[networkKey(context)];
    if (!network) missing = true;
    else if (!(await query(["network", "exists", network])))
      return { status: "network" };
  }
  if (credentials) {
    const secret =
      Object.hasOwn(config.secrets, engine) && config.secrets[engine];
    if (managed)
      return {
        status:
          secret && (await vault.read(secret).catch(() => null))
            ? "ready"
            : "secret",
      };
    if (!secret) missing = true;
    else if (!(await query(["secret", "exists", secret])))
      return { status: "secret" };
  }
  return { status: missing ? "missing" : "ready" };
}

export async function inspectLocalExecutor(
  context: ExecutorContext,
  directory = configurationRoot,
  query: PodmanQuery = queryPodman,
  vault = executorVault,
): Promise<LocalExecutorReport> {
  let config: ExecutorConfig;
  try {
    config = await readExecutorConfig(directory);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    )
      return listChoices(context, query);
    return { status: "invalid" };
  }
  if (!(await availableRuntimes(query)).includes(config.runtime))
    return { status: "runtime" };
  const report = await checkResources(context, config, query, vault);
  return report.status === "missing"
    ? listChoices(context, query, config)
    : report;
}

function selectedConfig(
  request: ExecutorSetupRequest,
  available: LocalExecutorReport,
  previous?: ExecutorConfig,
) {
  const { context, choices } = request;
  const { engine } = context;
  const { runtime, image, network, secret } = choices;
  if (
    available.status !== "missing" ||
    (available.runtimes &&
      (!runtime || !available.runtimes.includes(runtime))) ||
    (available.images && (!image || !available.images.includes(image))) ||
    (available.networks &&
      (!network || !available.networks.includes(network))) ||
    (available.secrets && (!secret || !available.secrets.includes(secret)))
  )
    throw new Error(t("execution.optionsChanged"));
  return validateExecutorConfig(
    {
      ...previous,
      runtime: previous?.runtime ?? runtime,
      images: {
        ...previous?.images,
        ...(available.images ? { [engine]: image } : {}),
      },
      ...(available.networks ? { [networkKey(context)]: network } : {}),
      secrets: {
        ...previous?.secrets,
        ...(available.secrets ? { [engine]: secret } : {}),
      },
    },
    CONFIG_FILE,
  );
}

export async function readUnchangedConfig(directory: string, revision: string) {
  const metadata = await lstat(join(directory, CONFIG_FILE));
  if (!metadata.isFile()) throw new Error("Expected a regular executor.json");
  const config = await readExecutorConfig(directory);
  if (revision !== configurationRevision(config))
    throw new Error(t("execution.configurationChanged"));
  return config;
}

export function checkContext(
  expected: EnvironmentContext,
  candidate: EnvironmentContext,
) {
  if (expected.target !== candidate.target)
    throw new Error(t("execution.targetChanged"));
  if (expected.localSetupFor !== candidate.localSetupFor)
    throw new Error(t("execution.settingsChanged"));
  for (const field of Object.keys(expected) as (keyof EnvironmentContext)[])
    if (expected[field] !== candidate[field])
      throw new Error(t("execution.settingsChanged"));
}

export async function saveLocalExecutor(
  currentContext: () => ExecutorContext,
  request: ExecutorSetupRequest,
  directory = configurationRoot,
  query: PodmanQuery = queryPodman,
): Promise<LocalExecutorReport> {
  const context = currentContext();
  checkContext(context, request.context);
  const previous = request.revision
    ? await readUnchangedConfig(directory, request.revision)
    : undefined;
  const available = await listChoices(context, query, previous);
  if (available.status !== "missing") return available;
  const config = selectedConfig(request, available, previous);
  const report = await checkResources(context, config, query);
  if (report.status !== "ready") return report;
  await commitConfiguration(directory, config, request.revision, () =>
    checkContext(context, currentContext()),
  );
  return report;
}

export async function commitConfiguration(
  directory: string,
  config: ExecutorConfig,
  revision: string | undefined,
  verifyContext: () => void,
) {
  const path = join(directory, CONFIG_FILE);
  const content = JSON.stringify(config, null, 2) + "\n";
  if (revision) {
    if (pendingChanges.has(path))
      throw new Error(t("execution.configurationChanged"));
    pendingChanges.add(path);
    try {
      await readUnchangedConfig(directory, revision);
      verifyContext();
      await writeAtomic(path, content);
    } finally {
      pendingChanges.delete(path);
    }
  } else {
    if (directory === configurationRoot)
      await mkdir(directory, { recursive: true, mode: 0o700 });
    verifyContext();
    await writeFile(path, content, { flag: "wx", mode: 0o600 });
  }
}
