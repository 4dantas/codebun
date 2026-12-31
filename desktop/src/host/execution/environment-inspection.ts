import type { LocalExecutorReport } from "../../contracts/local-executor";
import { currentImageTag } from "./agent-images";
import { existingConfiguration, type ExecutorServices } from "./automatic-executor";
import { fitExecutorLimits } from "./executor-capacity";
import { configurationRevision } from "./local-executor";
import { type ExecutorConfig } from "./podman";
import { installPodman, podmanInstaller } from "./podman-install";
import { runExecutorPodman } from "./podman-platform";
import { availableRuntimes } from "./podman-query";
import { configurationRoot } from "./preferences";
import { localInspection, type Limits, availableAgents, currentAgents, sharedImage } from "./environment-agents";

export async function accountState(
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

export async function installedState(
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
