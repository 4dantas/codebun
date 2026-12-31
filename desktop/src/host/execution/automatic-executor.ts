import { lstat, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AutomaticExecutorRequest,
  ExecutorContext,
  EnvironmentContext,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import { t } from "../../../../src/i18n/core";
import { executorVault } from "./executor-credentials";
import { prepareAgentImage, supportedImageEngines } from "./agent-images";
import type { ExecutionJob } from "./job";
import {
  availableRuntimes,
  checkContext,
  commitConfiguration,
  configurationRevision,
  queryPodman,
  readUnchangedConfig,
} from "./local-executor";
import {
  CONFIG_FILE,
  ExecutorSetupError,
  type ExecutorConfig,
  readExecutorConfig,
  runConfiguredJob,
  validateExecutorConfig,
} from "./podman";
import { preparePodmanPlatform, runExecutorPodman } from "./podman-platform";
import { configurationRoot } from "./preferences";

const TEST_TIMEOUT_MS = 90_000;
const TICKET_LIFETIME_MS = 15 * 60_000;
const MAX_KEY_LENGTH = 8192;

interface Preparation {
  currentContext: () => ExecutorContext;
  request: AutomaticExecutorRequest;
  limits: Pick<ExecutionJob["limits"], "cpu" | "memoryMiB" | "diskGiB">;
}

interface TestedEnvironment {
  context: ExecutorContext;
  expires: number;
  revision?: string;
  runtime: ExecutorConfig["runtime"];
  image: string;
  directory: string;
}

const tickets = new Map<string, TestedEnvironment>();
export const localServices = {
  platform: preparePodmanPlatform,
  vault: executorVault,
  query: queryPodman,
  image: (engines: string[]) => prepareAgentImage(engines, runExecutorPodman),
  test: runConfiguredJob,
};
export type ExecutorServices = typeof localServices;

export async function existingConfiguration(directory: string) {
  try {
    return await readExecutorConfig(directory);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
    )
      return;
    throw error;
  }
}

export async function backUpInvalidExecutor(
  currentContext: () => EnvironmentContext,
  expected: EnvironmentContext,
  directory = configurationRoot,
) {
  checkContext(currentContext(), expected);
  const path = join(directory, CONFIG_FILE);
  const before = await lstat(path);
  if (!before.isFile())
    throw new Error("Expected a regular executor configuration");
  try {
    await readExecutorConfig(directory);
    throw new Error("Valid executor configuration");
  } catch (error) {
    if (!(error instanceof ExecutorSetupError) || error.cause) throw error;
  }
  const after = await lstat(path);
  if (
    before.ino !== after.ino ||
    before.ctimeMs !== after.ctimeMs ||
    !after.isFile()
  )
    throw new Error(t("execution.configurationChanged"));
  checkContext(currentContext(), expected);
  await rename(path, `${path}.${randomUUID()}.bak`);
}

function canAutomate(engine: string, previous?: ExecutorConfig) {
  return (
    ["arm64", "x64"].includes(process.arch) &&
    supportedImageEngines.includes(engine) &&
    (!previous ||
      previous.managed?.includes(engine) ||
      (!Object.hasOwn(previous.images, engine) &&
        !Object.hasOwn(previous.secrets, engine)))
  );
}

export async function prepareLocalExecutor(
  preparation: Preparation,
  directory = configurationRoot,
  services: ExecutorServices = localServices,
): Promise<LocalExecutorReport> {
  const { currentContext, request } = preparation;
  const context = currentContext();
  checkContext(context, request.context);
  if (!context.internet || !context.credentials)
    return { status: "permissions", automatic: true };
  const previous = await existingConfiguration(directory).catch(() => null);
  if (previous === null) return { status: "invalid" };
  if (previous?.accounts || !canAutomate(context.engine, previous))
    return { status: "changed" };
  if (request.ticket || request.apiKey !== undefined)
    return finishSetup(preparation, directory, previous, services);
  const target = { context, directory, previous };
  return buildTestedEnvironment(preparation, target, services);
}

interface AutomationTarget {
  context: ExecutorContext;
  directory: string;
  previous: ExecutorConfig | undefined;
}

async function chooseRuntime(
  request: AutomaticExecutorRequest,
  previous: ExecutorConfig | undefined,
  services: ExecutorServices,
) {
  const { platform, status } = await services.platform();
  if (status !== "available") {
    const report = { status, platform, automatic: true };
    return { report };
  }
  const runtimes = await availableRuntimes(services.query);
  const isLinux = platform === "linux";
  const allowsContainer = request.allowSharedKernel === true;
  const prefersContainer =
    isLinux && allowsContainer && runtimes.includes("crun");
  const runtime =
    previous?.runtime ?? (prefersContainer ? "crun" : runtimes[0]);
  if (!runtime || !runtimes.includes(runtime))
    return { report: { status: "runtime" } as const };
  const needsConsent =
    !previous && runtime === "crun" && isLinux && !allowsContainer;
  if (needsConsent) {
    const report = {
      status: "sharedKernel",
      automatic: true,
      platform,
    } as const;
    return { report };
  }
  const canFallBackToContainer =
    !previous && isLinux && runtime === "krun" && runtimes.includes("crun");
  return { platform, runtime, canFallBackToContainer };
}

async function buildTestedEnvironment(
  preparation: Preparation,
  { context, directory, previous }: AutomationTarget,
  services: ExecutorServices,
): Promise<LocalExecutorReport> {
  const { currentContext, request } = preparation;
  const choice = await chooseRuntime(request, previous, services);
  if (choice.report) return choice.report;
  const { platform, runtime, canFallBackToContainer } = choice;
  checkContext(context, currentContext());
  const image = request.restoreImage
    ? previous?.previousImages?.[context.engine]
    : await services.image([context.engine]).catch(() => undefined);
  if (!image) return { status: "buildFailed", automatic: true };
  const environment = {
    context,
    directory,
    image,
    runtime,
    expires: Date.now() + TICKET_LIFETIME_MS,
    revision: previous && configurationRevision(previous),
  };
  const tested = await testEnvironment(
    preparation,
    environment,
    previous,
    services,
  );
  if (tested.status === "testFailed" && canFallBackToContainer)
    return { status: "sharedKernel", automatic: true, platform };
  return tested;
}

function agentConfig(
  environment: TestedEnvironment,
  secret: string,
  previous?: ExecutorConfig,
) {
  const {
    context: { engine },
    image,
    runtime,
  } = environment;
  const oldImage = previous?.images[engine];
  const canRevert =
    previous?.managed?.includes(engine) && oldImage && oldImage !== image;
  return validateExecutorConfig(
    {
      ...previous,
      runtime,
      ...(canRevert
        ? { previousImages: { ...previous.previousImages, [engine]: oldImage } }
        : {}),
      images: { ...previous?.images, [engine]: image },
      secrets: { ...previous?.secrets, [engine]: secret },
      managed: [...new Set([...(previous?.managed ?? []), engine])],
    },
    CONFIG_FILE,
  );
}

async function testEnvironment(
  preparation: Preparation,
  environment: TestedEnvironment,
  previous: ExecutorConfig | undefined,
  services: ExecutorServices,
): Promise<LocalExecutorReport> {
  const { context, revision, directory } = environment;
  const { engine } = context;
  const { cpu, memoryMiB, diskGiB } = preparation.limits;
  const verify = () => checkContext(context, preparation.currentContext());
  verify();
  const probe = agentConfig(
    environment,
    `codebun-managed-${engine}-probe`,
    previous,
  );
  const response = await services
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
      probe,
      AbortSignal.timeout(TEST_TIMEOUT_MS),
    )
    .catch(() => undefined);
  if (response?.text !== "codebun-ready")
    return { status: "testFailed", automatic: true };
  verify();
  const secret = previous?.secrets[engine];
  if (
    secret &&
    !preparation.request.replaceKey &&
    (await services.vault.read(secret).catch(() => null))
  ) {
    const updated = agentConfig(environment, secret, previous);
    await commitConfiguration(directory, updated, revision, verify);
    return {
      status: "ready",
      automatic: true,
      managed: true,
      canRestore: !!updated.previousImages?.[engine],
    };
  }
  for (const [identifier, pending] of tickets)
    if (
      pending.expires <= Date.now() ||
      (pending.context.engine === engine && pending.directory === directory)
    )
      tickets.delete(identifier);
  const ticket = randomUUID();
  tickets.set(ticket, environment);
  return { status: "apiKey", ticket, automatic: true };
}

async function finishSetup(
  { request, currentContext }: Preparation,
  directory: string,
  previous: ExecutorConfig | undefined,
  services: ExecutorServices,
): Promise<LocalExecutorReport> {
  const { ticket, apiKey } = request;
  const environment = ticket && tickets.get(ticket);
  if (!environment || !isTicketCurrent(environment, directory, previous))
    return { status: "changed" };
  const verify = () => checkContext(environment.context, currentContext());
  verify();
  if (!isUsableKey(apiKey))
    return { status: "keyFailed", ticket, automatic: true };
  tickets.delete(ticket);
  if (environment.revision)
    await readUnchangedConfig(directory, environment.revision);
  if (!(await services.query(["image", "exists", environment.image])))
    return { status: "changed" };
  verify();
  const approved = { environment, apiKey, previous, verify };
  return storeKeyAndCommit(approved, services);
}

function isTicketCurrent(
  environment: TestedEnvironment,
  directory: string,
  previous: ExecutorConfig | undefined,
) {
  return (
    environment.directory === directory &&
    environment.expires > Date.now() &&
    environment.revision === (previous && configurationRevision(previous))
  );
}

function isUsableKey(apiKey: unknown): apiKey is string {
  return (
    typeof apiKey === "string" &&
    !!apiKey.trim() &&
    apiKey.length <= MAX_KEY_LENGTH &&
    !/[\s\x00]/.test(apiKey)
  );
}

interface ApprovedKey {
  environment: TestedEnvironment;
  apiKey: string;
  previous: ExecutorConfig | undefined;
  verify: () => void;
}

async function storeKeyAndCommit(
  { environment, apiKey, previous, verify }: ApprovedKey,
  services: ExecutorServices,
): Promise<LocalExecutorReport> {
  const { directory, revision } = environment;
  const engine = environment.context.engine;
  const name = `codebun-managed-${engine}-${randomUUID()}`;
  const config = agentConfig(environment, name, previous);
  try {
    await services.vault.write(name, apiKey);
    if ((await services.vault.read(name)) !== apiKey)
      throw new Error("Credential verification failed");
  } catch {
    await services.vault.remove(name).catch(() => false);
    return { status: "keyFailed", automatic: true };
  }
  try {
    await commitConfiguration(directory, config, revision, verify);
  } catch {
    await services.vault.remove(name).catch(() => false);
    return { status: "changed" };
  }
  const replaced = previous?.secrets[engine];
  if (replaced && !Object.values(config.secrets).includes(replaced))
    await services.vault.remove(replaced).catch(() => false);
  return {
    status: "ready",
    automatic: true,
    managed: true,
    canRestore: !!config.previousImages?.[engine],
  };
}
