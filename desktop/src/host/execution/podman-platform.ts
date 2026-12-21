import { mkdir, lstat, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import {
  run,
  type RunOptions,
  type RunResult,
} from "../../../../src/adapters/process/process";

const MACHINE_NAME = "codebun";
const ROOTLESS_FORMAT = "{{.Host.Security.Rootless}}";
const RUNTIME_FIELD = ".Host.OCIRuntime.Name";
const PROBE_TIMEOUT_MS = 5_000;
const PROVISION_TIMEOUT_MS = 10 * 60_000;
const PODMAN_ERROR = 125;
const CONNECTION_ENV = new Set([
  "CONTAINER_CONNECTION",
  "CONTAINER_HOST",
  "CONTAINER_SSHKEY",
  "PODMAN_CONNECTIONS_CONF",
]);

interface PodmanPlatformReport {
  status: "available" | "install" | "machine" | "conflict" | "unavailable";
  platform: string;
  architecture?: string;
}

interface PodmanPlatformDependencies {
  platform: string;
  findExecutable: (name: string) => string | null;
  run: typeof run;
  connectionsPath?: string;
  prepareConnections?: (path: string) => Promise<void>;
}

interface MachineListEntry {
  Name: string;
  Running: boolean;
  Starting: boolean;
  VMType?: string;
  Port?: number;
  IdentityPath?: string;
  RemoteUsername?: string;
}

type MachinePlan =
  | { status: "machine"; action: "init" | "start"; provider?: string }
  | { status: "machine" | "conflict" | "unavailable"; action?: undefined }
  | { status: "available" };

function localPodmanEnvironment(
  connectionsPath?: string,
  overrides: RunOptions["env"] = {},
) {
  const env = { ...overrides };
  for (const key of CONNECTION_ENV) env[key] = undefined;
  for (const key of [...Object.keys(process.env), ...Object.keys(overrides)]) {
    if (CONNECTION_ENV.has(key.toUpperCase())) env[key] = undefined;
  }
  env.PODMAN_CONNECTIONS_CONF = connectionsPath;
  return env;
}

function findInstalledPodman(
  platform: string,
  locate: PodmanPlatformDependencies["findExecutable"],
) {
  const executable = locate("podman");
  if (executable) return executable;
  if (platform === "darwin")
    return (
      locate("/opt/podman/bin/podman") ??
      locate("/opt/homebrew/bin/podman") ??
      locate("/usr/local/bin/podman")
    );
  if (platform !== "win32") return null;

  const {
    LOCALAPPDATA: localAppData,
    ProgramFiles: programFiles,
    ProgramW6432: nativeProgramFiles,
  } = process.env;
  const installationRoots = [
    localAppData && win32.join(localAppData, "Programs"),
    nativeProgramFiles,
    programFiles,
  ];
  for (const directory of new Set(installationRoots)) {
    if (!directory) continue;
    const installed =
      locate(win32.join(directory, "Podman", "podman.exe")) ??
      locate(win32.join(directory, "RedHat", "Podman", "podman.exe"));
    if (installed) return installed;
  }
  return null;
}

function didSucceed(response: RunResult) {
  return response.code === 0 && !response.timedOut && !response.truncated;
}

function readOutput(response: RunResult) {
  return didSucceed(response) ? response.stdout.toString().trim() : undefined;
}

function readRows(response: RunResult): unknown[] | undefined {
  const output = readOutput(response);
  if (output === undefined) return;
  try {
    const rows: unknown = JSON.parse(output);
    if (Array.isArray(rows)) return rows;
  } catch {
    return;
  }
}

function isRecord(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === "object" && candidate !== null;
}

function isMachineListEntry(candidate: unknown): candidate is MachineListEntry {
  return (
    isRecord(candidate) &&
    typeof candidate.Name === "string" &&
    typeof candidate.Running === "boolean" &&
    typeof candidate.Starting === "boolean"
  );
}

function isMachineConnection(candidate: unknown, machine: MachineListEntry) {
  if (
    !isRecord(candidate) ||
    candidate.Name !== MACHINE_NAME ||
    candidate.ReadWrite !== true ||
    typeof candidate.URI !== "string" ||
    !candidate.Identity ||
    candidate.Identity !== machine.IdentityPath ||
    !machine.RemoteUsername
  )
    return false;

  const address = URL.parse(candidate.URI);
  return (
    address !== null &&
    address.protocol === "ssh:" &&
    address.hostname === "127.0.0.1" &&
    address.port === String(machine.Port) &&
    address.username === machine.RemoteUsername &&
    address.username !== "root" &&
    !address.password &&
    !address.search &&
    !address.hash &&
    /^\/run\/user\/[1-9]\d*\/podman\/podman\.sock$/.test(address.pathname)
  );
}

function rejectedCommand(stderr: string): RunResult {
  return {
    code: PODMAN_ERROR,
    stdout: Buffer.alloc(0),
    stderr,
    timedOut: false,
    truncated: false,
  };
}

function isExecutorRuntime(
  runtime: string | undefined,
): runtime is "krun" | "crun" {
  return runtime === "krun" || runtime === "crun";
}

function readRuntimeProbe(parameters: string[]) {
  const [flag, runtime, command, formatFlag, format] = parameters;
  if (
    parameters.length === 5 &&
    flag === "--runtime" &&
    isExecutorRuntime(runtime) &&
    command === "info" &&
    formatFlag === "--format" &&
    format === ROOTLESS_FORMAT
  )
    return runtime;
}

function isUnknownFlag(response: RunResult, flag: string) {
  return (
    response.code !== 0 &&
    !response.timedOut &&
    !response.truncated &&
    response.stderr.trim().split(/\r?\n/, 1)[0] ===
      `Error: unknown flag: ${flag}`
  );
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
  const privateConnections = usesMachine ? connectionsPath : undefined;
  let pendingPreparation: Promise<PodmanPlatformReport> | undefined;

  function report(
    status: PodmanPlatformReport["status"],
  ): PodmanPlatformReport {
    return { status, platform };
  }

  function probeOptions(signal?: AbortSignal) {
    return {
      env: localPodmanEnvironment(privateConnections),
      timeoutMs: PROBE_TIMEOUT_MS,
      signal,
    };
  }

  function executionTarget(executable: string) {
    return usesMachine
      ? [executable, "--connection", MACHINE_NAME]
      : [executable, "--remote=false"];
  }

  async function listMachines(executable: string, options: RunOptions) {
    const command = [executable, "machine", "list", "--format", "json"];
    const response = await execute([...command, "--all-providers"], options);
    const rows = readRows(
      isUnknownFlag(response, "--all-providers")
        ? await execute(command, options)
        : response,
    );
    return rows?.every(isMachineListEntry) ? rows : undefined;
  }

  async function inspectMachine(
    executable: string,
    options: RunOptions,
  ): Promise<MachinePlan> {
    const machines = await listMachines(executable, options);
    if (!machines) return { status: "unavailable" };
    if (
      machines.some(
        (machine) =>
          machine.Name !== MACHINE_NAME &&
          (machine.Running || machine.Starting),
      )
    )
      return { status: "conflict" };

    const dedicatedMachines = machines.filter(
      (machine) => machine.Name === MACHINE_NAME,
    );
    if (dedicatedMachines.length > 1) return { status: "conflict" };
    const [machine] = dedicatedMachines;
    if (!machine) return { status: "machine", action: "init" };
    if (machine.Starting) return { status: "machine" };

    const connections = readRows(
      await execute(
        [executable, "system", "connection", "list", "--format", "json"],
        options,
      ),
    );
    if (!connections) return { status: "unavailable" };
    if (
      !connections.some((connection) =>
        isMachineConnection(connection, machine),
      )
    )
      return { status: "conflict" };

    return machine.Running
      ? { status: "available" }
      : { status: "machine", action: "start", provider: machine.VMType };
  }

  async function provisionMachine(executable: string, plan: MachinePlan) {
    if (plan.status !== "machine" || !plan.action) return plan;
    const options = probeOptions();
    if (plan.action === "init") await prepareConnections?.(connectionsPath);
    if (plan.provider) options.env.CONTAINERS_MACHINE_PROVIDER = plan.provider;
    if (plan.action === "start") {
      const rootful = await execute(
        [
          executable,
          "machine",
          "inspect",
          "--format",
          "{{.Rootful}}",
          MACHINE_NAME,
        ],
        options,
      );
      if (readOutput(rootful) !== "false")
        return { status: "unavailable" } as const;
    }

    const command =
      plan.action === "init"
        ? [executable, "machine", "init", "--rootful=false"]
        : [executable, "machine", "start"];
    const provisionOptions = {
      ...options,
      timeoutMs: PROVISION_TIMEOUT_MS,
      keepDescendantsOnSuccess: plan.action === "start",
    };
    let response = await execute(
      [...command, "--update-connection=false", MACHINE_NAME],
      provisionOptions,
    );
    if (isUnknownFlag(response, "--update-connection"))
      response = await execute([...command, MACHINE_NAME], provisionOptions);
    const updated = await inspectMachine(executable, probeOptions());
    if (
      didSucceed(response) ||
      updated.status === "available" ||
      updated.status === "conflict"
    )
      return updated;
    return { status: "unavailable" } as const;
  }

  async function checkPlatform(action: "inspect" | "prepare" | "resume") {
    if (!usesMachine && platform !== "linux") return report("unavailable");
    try {
      const executable = findInstalledPodman(platform, findExecutable);
      if (!executable) return report("install");
      if (usesMachine) {
        let plan = await inspectMachine(executable, probeOptions());
        if (
          action === "prepare" &&
          plan.status === "machine" &&
          plan.action === "init"
        )
          plan = await provisionMachine(executable, plan);
        if (
          action !== "inspect" &&
          plan.status === "machine" &&
          plan.action === "start"
        )
          plan = await provisionMachine(executable, plan);
        if (plan.status !== "available") return report(plan.status);
      }
      const probe = await execute(
        [...executionTarget(executable), "info", "--format", ROOTLESS_FORMAT],
        probeOptions(),
      );
      return report(readOutput(probe) === "true" ? "available" : "unavailable");
    } catch (cause) {
      return report(
        (cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
          ? "install"
          : "unavailable",
      );
    }
  }

  async function runExecutorPodman(
    argv: string[],
    options: RunOptions = {},
  ): Promise<RunResult> {
    options.signal?.throwIfAborted();
    const [program, ...parameters] = argv;
    const runtimeProbe = readRuntimeProbe(parameters);
    const [command] = parameters;
    if (
      program !== "podman" ||
      !command ||
      (command.startsWith("-") && !runtimeProbe)
    )
      return rejectedCommand("Expected a Podman executor command");
    if (!usesMachine && platform !== "linux")
      return rejectedCommand("Podman platform unavailable");

    const executable = findInstalledPodman(platform, findExecutable);
    if (!executable)
      throw Object.assign(new Error("Podman executable not found"), {
        code: "ENOENT",
      });
    const env = localPodmanEnvironment(privateConnections, options.env);
    const target = executionTarget(executable);
    const probes = { ...probeOptions(options.signal), env };
    if (!usesMachine)
      return executeNativePodman(
        execute,
        target,
        parameters,
        { ...options, env },
        probes,
      );

    const machine = await inspectMachine(
      executable,
      probeOptions(options.signal),
    );
    if (machine.status !== "available")
      return rejectedCommand(`CodeBun Podman machine: ${machine.status}`);
    return executeMachinePodman(
      execute,
      target,
      parameters,
      { ...options, env },
      probes,
    );
  }

  function ensureMachine(action: "prepare" | "resume") {
    pendingPreparation ??= checkPlatform(action).finally(() => {
      pendingPreparation = undefined;
    });
    return pendingPreparation;
  }

  return {
    loginTerminal(container: string) {
      const executable = findInstalledPodman(platform, findExecutable);
      if (!executable) throw new Error("Podman unavailable");
      return {
        command: [
          ...executionTarget(executable),
          "start",
          "--attach",
          "--interactive",
          "--sig-proxy=false",
          "--detach-keys=",
          container,
        ],
        environment: {
          ...process.env,
          ...localPodmanEnvironment(privateConnections),
        },
      };
    },
    inspectPodmanPlatform: () => checkPlatform("inspect"),
    resumePodmanMachine: () => ensureMachine("resume"),
    preparePodmanPlatform: () => ensureMachine("prepare"),
    runExecutorPodman,
  };
}

async function executeNativePodman(
  execute: typeof run,
  target: string[],
  parameters: string[],
  options: RunOptions,
  probes: RunOptions,
) {
  if (parameters[0] !== "info" && parameters[0] !== "--runtime") {
    const rootless = await execute(
      [...target, "info", "--format", ROOTLESS_FORMAT],
      probes,
    );
    if (readOutput(rootless) !== "true")
      return rejectedCommand("Rootless Podman required");
  }
  return execute([...target, ...parameters], options);
}

async function executeMachinePodman(
  execute: typeof run,
  target: string[],
  parameters: string[],
  options: RunOptions,
  probes: RunOptions,
) {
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
  const format =
    runtime !== undefined
      ? `${ROOTLESS_FORMAT} {{${RUNTIME_FIELD}}}`
      : ROOTLESS_FORMAT;
  const rootless = await execute(
    [...target, "info", "--format", format],
    probes,
  );
  const expected = runtime !== undefined ? `true ${runtime}` : "true";
  if (
    readOutput(rootless) !== expected ||
    (runtime !== undefined && !isExecutorRuntime(runtime))
  )
    return rejectedCommand(
      "Rootless Podman with the requested runtime is required",
    );
  const argumentsForMachine =
    runtime !== undefined ? [command, ...parameters.slice(2)] : parameters;
  const supportedArguments =
    command === "run"
      ? argumentsForMachine.filter(
          (argument) =>
            argument !== "--env-host=false" &&
            argument !== "--default-mounts-file=/dev/null",
        )
      : argumentsForMachine;
  return execute([...target, ...supportedArguments], options);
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
