import { createHash, randomUUID } from "node:crypto";
import { run, spawnPipedProcess, type RunOptions, type RunResult } from "../../../../../src/adapters/process/process";
import type { ScreenVmOptions } from "../screen-vm";
import { beforeDeadline } from "./deadline";

export const RECIPE_LABEL = "org.codebun.autopilot.recipe";
export const OWNER_LABEL = "org.codebun.autopilot.owner";
export const PROFILE_LABEL = "org.codebun.autopilot.profile";
const RESOURCE_PREFIX = "codebun-autopilot-";
const PROFILE_PREFIX = `${RESOURCE_PREFIX}profile-`;
const PODMAN_TIMEOUT_MS = 5000;
const PODMAN_OUTPUT_BYTES = 1024 * 1024;
const PODMAN_EXIT_GRACE_MS = 250;
const PODMAN_REMOVE_TIMEOUT_MS = 3000;
const PODMAN_EXISTS_TIMEOUT_MS = 1000;
const CONTAINER_NOT_FOUND = 1;
const VM_CPUS = 2;
const VM_PIDS = 512;
const VM_NICENESS = 10;
const VM_OOM_SCORE_ADJUSTMENT = 500;
const CONNECTION_ENV = new Set(["CONTAINER_CONNECTION", "CONTAINER_HOST", "CONTAINER_SSHKEY", "PODMAN_CONNECTIONS_CONF"]);

export const imageIdPattern = /^(?:sha256:)?([a-f0-9]{64})$/;
export const containerNamePattern = /^codebun-autopilot-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const profileNamePattern = /^codebun-autopilot-profile-[a-f0-9]{64}$/;

export interface VmProcess {
  pid: number;
  stdin: {
    write(bytes: Uint8Array): number | Promise<number>;
    flush(): number | Promise<number>;
    end(): number | Promise<number>;
  };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
}

export interface ContainerRuntime {
  executable: string;
  kind: "systemKrun" | "downloadedKrun" | "crun";
}

export interface ContainerLaunch {
  runtime: ContainerRuntime;
  owner: string;
  name: string;
  image: string;
  launchArguments: readonly string[];
  memoryLimitMiB: ScreenVmOptions["memoryLimitMiB"];
  profileVolume?: string;
  timeoutSeconds?: number;
}

export function createContainerName() {
  return `${RESOURCE_PREFIX}${randomUUID()}`;
}

export function profileVolumeName(loginProfileId: string) {
  const digest = createHash("sha256").update(loginProfileId).digest("hex");
  return `${PROFILE_PREFIX}${digest}`;
}

function podmanEnvironment(overrides: RunOptions["env"] = {}) {
  const env = { ...overrides };
  for (const name of [...Object.keys(process.env), ...Object.keys(env)]) {
    if (CONNECTION_ENV.has(name.toUpperCase())) env[name] = undefined;
  }
  return env;
}

export function createLocalPodman(executable: string, execute: typeof run, spawn: typeof defaultSpawnVm) {
  const command = [executable, "--remote=false"];
  return {
    async execute(parameters: string[], options: RunOptions = {}) {
      const timeoutMs = options.timeoutMs ?? PODMAN_TIMEOUT_MS;
      const signal = options.signal;
      signal?.throwIfAborted();
      return beforeDeadline(execute([...command, ...parameters], {
        ...options,
        timeoutMs,
        maxOutput: options.maxOutput ?? PODMAN_OUTPUT_BYTES,
        env: podmanEnvironment(options.env),
      }), timeoutMs + PODMAN_EXIT_GRACE_MS, `Podman ${parameters[0]} did not exit`, signal);
    },
    spawn(launch: ContainerLaunch) {
      return spawn([...command, ...containerArguments(launch)], podmanEnvironment());
    },
  };
}

export type LocalPodman = ReturnType<typeof createLocalPodman>;

export function defaultSpawnVm(command: string[], env: RunOptions["env"]): VmProcess {
  return spawnPipedProcess(["nice", "-n", String(VM_NICENESS), ...command], { env });
}

export function didPodmanSucceed(command: RunResult) {
  return command.code === 0 && !command.timedOut && !command.truncated;
}

export async function requirePodmanOutput(podman: LocalPodman, parameters: string[], options?: RunOptions) {
  const command = await podman.execute(parameters, options);
  if (!didPodmanSucceed(command))
    throw new Error(command.stderr.trim() || `Podman ${parameters[0]} failed`);
  return command.stdout.toString().trim();
}

export async function removeAutopilotContainer(podman: LocalPodman, name: string) {
  const removal = requirePodmanOutput(podman, ["rm", "--force", "--ignore", name], { timeoutMs: PODMAN_REMOVE_TIMEOUT_MS })
    .then(() => undefined, (error: unknown) => ({ error }));
  const failure = await removal;
  const exists = await podman.execute(["container", "exists", name], { timeoutMs: PODMAN_EXISTS_TIMEOUT_MS })
    .catch(() => undefined);
  if (exists && !exists.timedOut && !exists.truncated) {
    if (exists.code === CONTAINER_NOT_FOUND) return;
    if (exists.code === 0) throw new Error(`Autopiloto container ${name} still exists`, { cause: failure?.error });
  }
  if (failure) throw failure.error;
}

function runtimeLimits({ runtime, memoryLimitMiB }: ContainerLaunch) {
  if (runtime.kind === "crun") return [`--memory=${memoryLimitMiB}m`, `--cpus=${VM_CPUS}`];
  return ["--annotation", `krun.ram_mib=${memoryLimitMiB}`, "--annotation", `krun.cpus=${VM_CPUS}`];
}

export function containerArguments(launch: ContainerLaunch) {
  const { name, owner, runtime, image, profileVolume, timeoutSeconds } = launch;
  const mounts = profileVolume
    ? ["--volume", `${profileVolume}:/home/browser/profile:nosuid,nodev`]
    : [];
  return [
    "run", "-i", "--rm", "--name", name, "--label", `${OWNER_LABEL}=${owner}`, "--runtime", runtime.executable,
    "--network=none",
    "--pull=never", "--log-driver=none", `--pids-limit=${VM_PIDS}`, `--oom-score-adj=${VM_OOM_SCORE_ADJUSTMENT}`, "--http-proxy=false", "--env-host=false",
    "--unsetenv-all", "--env=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "--no-hosts", "--image-volume=ignore", "--systemd=false", "--sig-proxy=false",
    ...launch.launchArguments,
    ...runtimeLimits(launch),
    ...mounts,
    ...(timeoutSeconds ? ["--timeout", String(timeoutSeconds)] : []),
    image,
  ];
}

export async function prepareProfileVolume(podman: LocalPodman, loginProfileId: string) {
  const name = profileVolumeName(loginProfileId);
  await requirePodmanOutput(podman, ["volume", "create", "--ignore", "--label", `${PROFILE_LABEL}=true`, name]);
  const label = await requirePodmanOutput(podman, ["volume", "inspect", "--format", `{{index .Labels "${PROFILE_LABEL}"}}`, name]);
  if (label !== "true") throw new Error("Autopiloto profile volume name is already in use");
  return name;
}

export async function removeProfileVolumes(podman: LocalPodman, loginProfileId?: string) {
  const names = await requirePodmanOutput(podman, [
    "volume", "ls", "--filter", `label=${PROFILE_LABEL}=true`, "--format", "{{.Name}}",
  ]);
  const selected = loginProfileId === undefined ? undefined : profileVolumeName(loginProfileId);
  for (const name of names.split(/\r?\n/)) {
    if (profileNamePattern.test(name) && (!selected || selected === name))
      await requirePodmanOutput(podman, ["volume", "rm", name]);
  }
}
