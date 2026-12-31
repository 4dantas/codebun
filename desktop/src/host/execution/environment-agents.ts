import { supportedImageEngines } from "./agent-images";
import { localServices } from "./automatic-executor";
import type { ExecutionJob } from "./job";
import { type ExecutorConfig } from "./podman";
import { inspectPodmanPlatform } from "./podman-platform";

export const localInspection = { ...localServices, platform: inspectPodmanPlatform };

export type Limits = Pick<ExecutionJob["limits"], "cpu" | "memoryMiB" | "diskGiB">;

export function availableAgents(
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

export function currentAgents(config?: ExecutorConfig) {
  return supportedImageEngines.filter((engine) =>
    config?.managed?.includes(engine),
  );
}

export function sharedImage(engines: string[], images?: Record<string, string>) {
  const first = images?.[engines[0]];
  if (first && engines.every((engine) => images?.[engine] === first))
    return first;
}
