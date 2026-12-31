import type {
  EnvironmentContext,
  EnvironmentSetupRequest,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import { selectedImageEngines } from "./agent-images";
import {
  existingConfiguration,
  localServices,
  type ExecutorServices,
} from "./automatic-executor";
import type { ReportStage } from "./installations";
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
import { availableRuntimes } from "./podman-query";
import { configurationRoot } from "./preferences";
import { type Limits, availableAgents, currentAgents, sharedImage } from "./environment-agents";
export { inspectEnvironment, installLocalPodman } from "./environment-inspection";
const CHECK_TIMEOUT_MS = 90_000;

interface EnvironmentSetup {
  currentContext: () => EnvironmentContext;
  request: EnvironmentSetupRequest;
  limits: Limits;
  reportStage?: ReportStage;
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
  checkContext(currentContext(), request.context);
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
  const selection = { ...choice, previous, engines };
  return buildEnvironment(setup, selection, { directory, services });
}

interface RuntimeSelection {
  previous: ExecutorConfig | undefined;
  engines: string[];
  runtime: ExecutorConfig["runtime"];
  canUseContainer: boolean;
}

async function buildEnvironment(
  setup: EnvironmentSetup,
  { previous, engines, runtime, canUseContainer }: RuntimeSelection,
  target: { directory: string; services: ExecutorServices },
): Promise<LocalExecutorReport> {
  const { request, currentContext } = setup;
  const { directory, services } = target;
  const verify = () => checkContext(currentContext(), request.context);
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
