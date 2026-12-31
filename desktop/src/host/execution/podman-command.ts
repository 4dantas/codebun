import {
  run,
  type RunOptions,
  type RunResult,
} from "../../../../src/adapters/process/process";
import {
  ROOTLESS_FORMAT,
  readOutput,
  rejectedCommand,
  isExecutorRuntime,
  readRuntimeProbe,
} from "./podman-probe";

export const RUNTIME_FIELD = ".Host.OCIRuntime.Name";

const HOST_ONLY_ARGUMENTS = new Set([
  "--env-host=false",
  "--default-mounts-file=/dev/null",
]);

export interface PodmanExecution {
  execute: typeof run;
  probe: (argv: string[]) => Promise<RunResult>;
  target: string[];
  parameters: string[];
  options: RunOptions;
}

export async function executeNativePodman({
  execute,
  probe,
  target,
  parameters,
  options,
}: PodmanExecution) {
  if (parameters[0] !== "info" && parameters[0] !== "--runtime") {
    const rootless = await probe([...target, "info", "--format", ROOTLESS_FORMAT]);
    if (readOutput(rootless) !== "true")
      return rejectedCommand("Rootless Podman required");
  }
  return execute([...target, ...parameters], options);
}

export async function executeMachinePodman({
  execute,
  probe,
  target,
  parameters,
  options,
}: PodmanExecution) {
  const runtimeProbe = readRuntimeProbe(parameters);
  if (runtimeProbe) {
    const format = `{{if eq ${RUNTIME_FIELD} "${runtimeProbe}"}}${ROOTLESS_FORMAT}{{else}}false{{end}}`;
    return execute([...target, "info", "--format", format], options);
  }

  const [command, firstFlag] = parameters;
  const runtime =
    (command === "run" || command === "create") &&
    firstFlag?.startsWith("--runtime=")
      ? firstFlag.slice("--runtime=".length)
      : undefined;
  const hasRuntime = runtime !== undefined;
  const format = hasRuntime
    ? `${ROOTLESS_FORMAT} {{${RUNTIME_FIELD}}}`
    : ROOTLESS_FORMAT;
  const rootless = await probe([...target, "info", "--format", format]);
  const expected = hasRuntime ? `true ${runtime}` : "true";
  const isRuntimeAllowed = !hasRuntime || isExecutorRuntime(runtime);
  if (readOutput(rootless) !== expected || !isRuntimeAllowed)
    return rejectedCommand(
      "Rootless Podman with the requested runtime is required",
    );
  const argumentsForMachine = hasRuntime
    ? [command, ...parameters.slice(2)]
    : parameters;
  const supportedArguments =
    command === "run"
      ? argumentsForMachine.filter(
          (argument) => !HOST_ONLY_ARGUMENTS.has(argument),
        )
      : argumentsForMachine;
  return execute([...target, ...supportedArguments], options);
}
