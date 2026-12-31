import { inspectMachine, probeOptions, provisionMachine, type PodmanHost } from "./podman-machine";
import { mkdir, lstat, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  run,
  type RunOptions,
  type RunResult,
} from "../../../../src/adapters/process/process";
import { type PodmanPlatformDependencies, localPodmanEnvironment, findInstalledPodman } from "./podman-executable";
import {
  ROOTLESS_FORMAT,
  readOutput,
  rejectedCommand,
  readRuntimeProbe,
} from "./podman-probe";
import { type PodmanExecution, executeNativePodman, executeMachinePodman } from "./podman-command";
import { MACHINE_NAME } from "./podman-machine";

interface PodmanPlatformReport {
  status: "available" | "install" | "machine" | "conflict" | "unavailable";
  platform: string;
  architecture?: string;
}

export async function preparePrivateConnections(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!previous) return;
  if (!previous.isFile())
    throw new Error("Expected a private connections file");
  await rename(path, `${path}.${randomUUID()}.bak`);
}

export function createPodmanPlatform({
  platform,
  findExecutable,
  run: execute,
  prepareConnections,
  connectionsPath = join(
    homedir(),
    ".config",
    "codebun",
    "podman-connections.json",
  ),
}: PodmanPlatformDependencies) {
  const usesMachine = platform === "win32" || platform === "darwin";
  const host: PodmanHost = {
    platform,
    usesMachine,
    execute,
    findExecutable,
    connectionsPath,
    privateConnections: usesMachine ? connectionsPath : undefined,
    prepareConnections,
  };
  let pendingPreparation: Promise<PodmanPlatformReport> | undefined;

  function ensureMachine(action: "prepare" | "resume") {
    pendingPreparation ??= checkPlatform(host, action).finally(() => {
      pendingPreparation = undefined;
    });
    return pendingPreparation;
  }

  return {
    loginTerminal: (container: string) => loginCommand(host, container),
    inspectPodmanPlatform: () => checkPlatform(host, "inspect"),
    resumePodmanMachine: () => ensureMachine("resume"),
    preparePodmanPlatform: () => ensureMachine("prepare"),
    runExecutorPodman: (
      argv: string[],
      options: RunOptions = {},
      executeCommand = execute,
    ) => runExecutorCommand(host, argv, { options, execute: executeCommand }),
  };
}

function executionTarget({ usesMachine }: PodmanHost, executable: string) {
  return usesMachine
    ? [executable, "--connection", MACHINE_NAME]
    : [executable, "--remote=false"];
}

type PlatformAction = "inspect" | "prepare" | "resume";

async function checkPlatform(
  host: PodmanHost,
  action: PlatformAction,
): Promise<PodmanPlatformReport> {
  const { platform, usesMachine } = host;
  if (!usesMachine && platform !== "linux")
    return { status: "unavailable", platform };
  try {
    const executable = findInstalledPodman(platform, host.findExecutable);
    if (!executable) return { status: "install", platform };
    return {
      status: await probePlatform(host, executable, action),
      platform,
    };
  } catch (cause) {
    const isMissing =
      (cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    return { status: isMissing ? "install" : "unavailable", platform };
  }
}

async function probePlatform(
  host: PodmanHost,
  executable: string,
  action: PlatformAction,
): Promise<PodmanPlatformReport["status"]> {
  if (host.usesMachine) {
    const plan = await prepareMachine(host, executable, action);
    if (plan.status !== "available") return plan.status;
  }
  const probe = await host.execute(
    [...executionTarget(host, executable), "info", "--format", ROOTLESS_FORMAT],
    probeOptions(host),
  );
  return readOutput(probe) === "true" ? "available" : "unavailable";
}

async function prepareMachine(
  host: PodmanHost,
  executable: string,
  action: PlatformAction,
) {
  let plan = await inspectMachine(host, executable, probeOptions(host));
  if (
    action === "prepare" &&
    plan.status === "machine" &&
    plan.action === "init"
  )
    plan = await provisionMachine(host, executable, plan);
  if (
    action !== "inspect" &&
    plan.status === "machine" &&
    plan.action === "start"
  )
    plan = await provisionMachine(host, executable, plan);
  return plan;
}

function executorCommandProblem(
  { usesMachine, platform }: PodmanHost,
  [program, ...parameters]: string[],
) {
  const [command] = parameters;
  const isForbiddenFlag =
    command?.startsWith("-") && !readRuntimeProbe(parameters);
  if (program !== "podman" || !command || isForbiddenFlag)
    return "Expected a Podman executor command";
  if (!usesMachine && platform !== "linux")
    return "Podman platform unavailable";
}

async function runExecutorCommand(
  host: PodmanHost,
  argv: string[],
  { options, execute }: { options: RunOptions; execute: typeof run },
): Promise<RunResult> {
  options.signal?.throwIfAborted();
  const problem = executorCommandProblem(host, argv);
  if (problem) return rejectedCommand(problem);
  const executable = findInstalledPodman(host.platform, host.findExecutable);
  if (!executable)
    throw Object.assign(new Error("Podman executable not found"), {
      code: "ENOENT",
    });
  const env = localPodmanEnvironment(host.privateConnections, options.env);
  const probes = { ...probeOptions(host, options.signal), env };
  const execution: PodmanExecution = {
    execute,
    probe: (command) => host.execute(command, probes),
    target: executionTarget(host, executable),
    parameters: argv.slice(1),
    options: { ...options, env },
  };
  if (!host.usesMachine) return executeNativePodman(execution);

  const machine = await inspectMachine(
    host,
    executable,
    probeOptions(host, options.signal),
  );
  if (machine.status !== "available")
    return rejectedCommand(`CodeBun Podman machine: ${machine.status}`);
  return executeMachinePodman(execution);
}

function loginCommand(host: PodmanHost, container: string) {
  const executable = findInstalledPodman(host.platform, host.findExecutable);
  if (!executable) throw new Error("Podman unavailable");
  return {
    command: [
      ...executionTarget(host, executable),
      "start",
      "--attach",
      "--interactive",
      "--sig-proxy=false",
      "--detach-keys=",
      container,
    ],
    environment: {
      ...process.env,
      ...localPodmanEnvironment(host.privateConnections),
    },
  };
}

export const {
  inspectPodmanPlatform,
  resumePodmanMachine,
  preparePodmanPlatform,
  runExecutorPodman,
  loginTerminal,
} = createPodmanPlatform({
  platform: process.platform,
  prepareConnections: preparePrivateConnections,
  findExecutable: (name) => Bun.which(name),
  run,
});
