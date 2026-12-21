import type {
  EnvironmentContext,
  EnvironmentSetupRequest,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import {
  currentImageTag,
  selectedImageEngines,
  supportedImageEngines,
} from "./agent-images";
import {
  existingConfiguration,
  localServices,
  type ExecutorServices,
} from "./automatic-executor";
import { fitExecutorLimits } from "./executor-capacity";
import type { ReportStage } from "./installations";
import type { ExecutionJob } from "./job";
import {
  checkContext,
  commitConfiguration,
  configurationRevision,
} from "./local-executor";
import {
  CONFIG_FILE,
  type ExecutorConfig,
  validateExecutorConfig,
} from "./podman";
import { installPodman, podmanInstaller } from "./podman-install";
import { inspectPodmanPlatform, runExecutorPodman } from "./podman-platform";
import { availableRuntimes } from "./podman-query";
import { configurationRoot } from "./preferences";

const localInspection = { ...localServices, platform: inspectPodmanPlatform };
const CHECK_TIMEOUT_MS = 90_000;
type Limits = Pick<ExecutionJob["limits"], "cpu" | "memoryMiB" | "diskGiB">;

interface EnvironmentSetup {
  currentContext: () => EnvironmentContext;
  request: EnvironmentSetupRequest;
  limits: Limits;
  reportStage?: ReportStage;
}

function availableAgents(
  config?: ExecutorConfig,
  architecture: string = process.arch,
) {
  if (!["x64", "arm64"].includes(architecture)) return [];
  return supportedImageEngines.filter(
    (engine) =>
      !config ||
      config.managed?.includes(engine) ||
      (!Object.hasOwn(config.images, engine) &&
        (!Object.hasOwn(config.secrets, engine) ||
          config.secrets[engine].startsWith(`codebun-managed-${engine}-`))),
  );
}

function currentAgents(config?: ExecutorConfig) {
  return supportedImageEngines.filter((engine) =>
    config?.managed?.includes(engine),
  );
}

function sharedImage(engines: string[], images?: Record<string, string>) {
  const first = images?.[engines[0]];
  if (first && engines.every((engine) => images?.[engine] === first))
    return first;
}

async function accountState(
  config: ExecutorConfig,
  services: ExecutorServices,
) {
  const accounts: string[] = [];
  const keys: string[] = [];
  for (const engine of currentAgents(config)) {
    const volume = config.accounts?.[engine];
    const key = config.secrets[engine];
    if (volume) {
      if (await services.query(["volume", "exists", volume]))
        accounts.push(engine);
    } else if (key && (await services.vault.read(key).catch(() => null)))
      keys.push(engine);
  }
  return { accounts, keys };
}

export async function inspectEnvironment(
  limits: Limits,
  directory = configurationRoot,
  services: ExecutorServices = localInspection,
): Promise<LocalExecutorReport> {
  const config = await existingConfiguration(directory).catch(() => null);
  if (config === null) return { status: "invalid" };
  const {
    status,
    platform,
    architecture = process.arch,
  } = await services.platform();
  const agents = availableAgents(config, architecture);
  const installed = currentAgents(config);
  const summary = {
    platform,
    architecture,
    agents,
    installed,
    runtime: config?.runtime,
    revision: config && configurationRevision(config),
  };
  if (status !== "available")
    return {
      ...summary,
      status,
      installer:
        status === "install" && services === localInspection
          ? podmanInstaller()?.name
          : undefined,
    };
  const runtimes = await availableRuntimes(services.query);
  if (!runtimes.length || (config && !runtimes.includes(config.runtime)))
    return { ...summary, status: "runtime" };
  const resources =
    services === localInspection
      ? await fitExecutorLimits(limits, runExecutorPodman)
      : undefined;
  if (!config || !installed.length)
    return {
      ...summary,
      resources,
      status: "missing",
      requiresSharedKernel:
        !config && platform === "linux" && runtimes[0] === "crun",
    };
  return {
    ...summary,
    resources,
    ...(await installedState(config, installed, services)),
  };
}

async function installedState(
  config: ExecutorConfig,
  installed: string[],
  services: ExecutorServices,
): Promise<LocalExecutorReport> {
  const image = sharedImage(installed, config.images);
  const hasImage = image && (await services.query(["image", "exists", image]));
  const isOutdated =
    hasImage &&
    !(await services.query(["image", "exists", currentImageTag(installed)]));
  const requiresUpdate = !config.accounts || !image || !!isOutdated;
  return {
    requiresUpdate,
    ...(await accountState(config, services)),
    status: requiresUpdate ? "missing" : hasImage ? "ready" : "image",
    canRestore:
      !!sharedImage(installed, config.previousImages) && !requiresUpdate,
  };
}

export async function installLocalPodman(
  limits: Limits,
  directory = configurationRoot,
): Promise<LocalExecutorReport> {
  const before = await inspectEnvironment(limits, directory);
  if (before.status !== "install" || !before.installer) return before;
  if (!(await installPodman())) return { ...before, status: "installFailed" };
  const after = await inspectEnvironment(limits, directory);
  return after.status === "install"
    ? { ...after, status: "installFailed" }
    : after;
}

function environmentConfig(
  previous: ExecutorConfig | undefined,
  runtime: ExecutorConfig["runtime"],
  engines: string[],
  image: string,
) {
  const installed = currentAgents(previous);
  const images = { ...previous?.images };
  for (const engine of installed) delete images[engine];
  for (const engine of engines) images[engine] = image;
  const managed = [
    ...(previous?.managed ?? []).filter(
      (engine) => !installed.includes(engine),
    ),
    ...engines,
  ];
  const oldImage =
    previous?.accounts && sharedImage(installed, previous.images);
  const canRestore = oldImage && installed.join() === engines.join();
  const previousImages =
    canRestore && oldImage !== image
      ? Object.fromEntries(engines.map((engine) => [engine, oldImage]))
      : canRestore
        ? previous?.previousImages
        : undefined;
  return validateExecutorConfig(
    {
      ...previous,
      runtime,
      images,
      managed,
      previousImages,
      accounts: previous?.accounts ?? {},
      secrets: previous?.secrets ?? {},
    },
    CONFIG_FILE,
  );
}

async function verifyAgents(
  setup: EnvironmentSetup,
  engines: string[],
  config: ExecutorConfig,
  services: ExecutorServices,
) {
  const { cpu, memoryMiB, diskGiB } = setup.limits;
  for (const engine of engines) {
    checkContext(setup.currentContext(), setup.request.context);
    setup.reportStage?.({ stage: "test", engine });
    const reply = await services
      .test(
        {
          engine,
          readOnly: true,
          healthCheck: true,
          prompt: "",
          files: {},
          limits: {
            cpu,
            memoryMiB,
            diskGiB,
            credentials: false,
            internet: true,
            lan: false,
          },
        },
        config,
        AbortSignal.timeout(CHECK_TIMEOUT_MS),
      )
      .catch(() => undefined);
    if (reply?.text !== "codebun-ready") return engine;
  }
}

async function selectRuntime(
  request: EnvironmentSetupRequest,
  previous: ExecutorConfig | undefined,
  services: ExecutorServices,
) {
  const { platform, status, architecture } = await services.platform();
  if (status !== "available") return { status, platform };
  const agents = availableAgents(previous, architecture);
  if (request.engines.some((engine) => !agents.includes(engine)))
    return { status: "changed" } as const;
  const runtimes = await availableRuntimes(services.query);
  const canUseContainer =
    !previous && platform === "linux" && runtimes.includes("crun");
  const runtime =
    previous?.runtime ??
    (canUseContainer && request.allowSharedKernel === true
      ? "crun"
      : runtimes[0]);
  if (!runtime || !runtimes.includes(runtime))
    return { status: "runtime" } as const;
  if (
    canUseContainer &&
    runtime === "crun" &&
    request.allowSharedKernel !== true
  )
    return { status: "sharedKernel" } as const;
  return { status: "available", runtime, canUseContainer } as const;
}

function restoreSharedImage(
  previous: ExecutorConfig | undefined,
  engines: string[],
) {
  if (!previous?.accounts || currentAgents(previous).join() !== engines.join())
    return;
  return sharedImage(engines, previous.previousImages);
}

export async function installEnvironment(
  setup: EnvironmentSetup,
  directory = configurationRoot,
  services: ExecutorServices = localServices,
): Promise<LocalExecutorReport> {
  const { request, currentContext } = setup;
  const verify = () => checkContext(currentContext(), request.context);
  verify();
  const previous = await existingConfiguration(directory).catch(() => null);
  if (previous === null) return { status: "invalid" };
  const engines = selectedImageEngines(request.engines);
  if (
    !engines ||
    request.revision !== (previous && configurationRevision(previous))
  )
    return { status: "changed" };
  if (!request.context.internet) return { status: "permissions" };
  const choice = await selectRuntime(request, previous, services);
  if (choice.status !== "available") return choice;
  const { runtime, canUseContainer } = choice;
  verify();
  const image = request.restoreImage
    ? restoreSharedImage(previous, engines)
    : await services.image(engines).catch(() => undefined);
  if (!image) return { status: "buildFailed" };
  const config = environmentConfig(previous, runtime, engines, image);
  const failedEngine = await verifyAgents(setup, engines, config, services);
  if (failedEngine)
    return canUseContainer && runtime === "krun"
      ? { status: "sharedKernel" }
      : { status: "testFailed", failedEngine };
  await commitConfiguration(directory, config, request.revision, verify);
  return {
    status: "ready",
    installed: engines,
    revision: configurationRevision(config),
  };
}
