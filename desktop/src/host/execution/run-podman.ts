import { runExecutorPodman } from "./podman-platform";
import type { run, RunOptions } from "../../../../src/adapters/process/process";
import { ExecutorSetupError } from "./executor-setup-error";

export async function runPodman(
  argv: string[],
  options: RunOptions,
  execute?: typeof run,
) {
  try {
    return await runExecutorPodman(argv, options, execute);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT")
      throw new ExecutorSetupError("Execução isolada: Podman indisponível", {
        cause,
      });
    throw cause;
  }
}
