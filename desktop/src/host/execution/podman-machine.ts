import type { run, RunOptions } from "../../../../src/adapters/process/process";
import { localPodmanEnvironment, type PodmanPlatformDependencies } from "./podman-executable";
import { didSucceed, isRecord, isUnknownFlag, readOutput, readRows } from "./podman-probe";

export const MACHINE_NAME = "codebun";

export const PROBE_TIMEOUT_MS = 5_000;

export const PROVISION_TIMEOUT_MS = 10 * 60_000;

export interface MachineListEntry {
  Name: string;
  Running: boolean;
  Starting: boolean;
  VMType?: string;
  Port?: number;
  IdentityPath?: string;
  RemoteUsername?: string;
}

export type MachinePlan =
  | { status: "machine"; action: "init" | "start"; provider?: string }
  | { status: "machine" | "conflict" | "unavailable"; action?: undefined }
  | { status: "available" };

export function isMachineListEntry(candidate: unknown): candidate is MachineListEntry {
  return (
    isRecord(candidate) &&
    typeof candidate.Name === "string" &&
    typeof candidate.Running === "boolean" &&
    typeof candidate.Starting === "boolean"
  );
}

export function isMachineConnection(
  candidate: unknown,
  machine: MachineListEntry,
) {
  if (!isDedicatedEntry(candidate)) return false;
  if (!usesMachineIdentity(candidate, machine)) return false;
  const address = URL.parse(candidate.URI);
  return (
    address !== null &&
    isLoopbackEndpoint(address, machine) &&
    isUnprivilegedUser(address, machine) &&
    isRootlessSocket(address)
  );
}

function isDedicatedEntry(
  candidate: unknown,
): candidate is Record<string, unknown> & { URI: string } {
  return (
    isRecord(candidate) &&
    candidate.Name === MACHINE_NAME &&
    candidate.ReadWrite === true &&
    typeof candidate.URI === "string"
  );
}

function usesMachineIdentity(
  candidate: Record<string, unknown>,
  machine: MachineListEntry,
) {
  if (!candidate.Identity || !machine.RemoteUsername) return false;
  return candidate.Identity === machine.IdentityPath;
}

function isLoopbackEndpoint(address: URL, machine: MachineListEntry) {
  return (
    address.protocol === "ssh:" &&
    address.hostname === "127.0.0.1" &&
    address.port === String(machine.Port)
  );
}

function isUnprivilegedUser(address: URL, machine: MachineListEntry) {
  const { username, password } = address;
  return username === machine.RemoteUsername && username !== "root" && !password;
}

function isRootlessSocket({ search, hash, pathname }: URL) {
  const hasExtras = search || hash;
  return (
    !hasExtras && /^\/run\/user\/[1-9]\d*\/podman\/podman\.sock$/.test(pathname)
  );
}

export interface PodmanHost {
  platform: string;
  usesMachine: boolean;
  execute: typeof run;
  findExecutable: PodmanPlatformDependencies["findExecutable"];
  connectionsPath: string;
  privateConnections?: string;
  prepareConnections?: PodmanPlatformDependencies["prepareConnections"];
}

export function probeOptions(host: PodmanHost, signal?: AbortSignal) {
  return {
    env: localPodmanEnvironment(host.privateConnections),
    timeoutMs: PROBE_TIMEOUT_MS,
    signal,
  };
}

async function listMachines(
  { execute }: PodmanHost,
  executable: string,
  options: RunOptions,
) {
  const command = [executable, "machine", "list", "--format", "json"];
  const response = await execute([...command, "--all-providers"], options);
  const rows = readRows(
    isUnknownFlag(response, "--all-providers")
      ? await execute(command, options)
      : response,
  );
  return rows?.every(isMachineListEntry) ? rows : undefined;
}

export async function inspectMachine(
  host: PodmanHost,
  executable: string,
  options: RunOptions,
): Promise<MachinePlan> {
  const machines = await listMachines(host, executable, options);
  if (!machines) return { status: "unavailable" };
  const selection = selectDedicatedMachine(machines);
  if (!selection.machine) return selection.plan;
  return inspectConnection(host, executable, options, selection.machine);
}

function selectDedicatedMachine(
  machines: MachineListEntry[],
):
  | { plan: MachinePlan; machine?: undefined }
  | { machine: MachineListEntry } {
  const isAnotherMachineUp = machines.some(
    (machine) =>
      machine.Name !== MACHINE_NAME && (machine.Running || machine.Starting),
  );
  if (isAnotherMachineUp) return { plan: { status: "conflict" } };
  const dedicatedMachines = machines.filter(
    (machine) => machine.Name === MACHINE_NAME,
  );
  if (dedicatedMachines.length > 1) return { plan: { status: "conflict" } };
  const [machine] = dedicatedMachines;
  if (!machine) return { plan: { status: "machine", action: "init" } };
  if (machine.Starting) return { plan: { status: "machine" } };
  return { machine };
}

async function inspectConnection(
  { execute }: PodmanHost,
  executable: string,
  options: RunOptions,
  machine: MachineListEntry,
): Promise<MachinePlan> {
  const connections = readRows(
    await execute(
      [executable, "system", "connection", "list", "--format", "json"],
      options,
    ),
  );
  if (!connections) return { status: "unavailable" };
  const isConnected = connections.some((connection) =>
    isMachineConnection(connection, machine),
  );
  if (!isConnected) return { status: "conflict" };
  return machine.Running
    ? { status: "available" }
    : { status: "machine", action: "start", provider: machine.VMType };
}

export async function provisionMachine(
  host: PodmanHost,
  executable: string,
  plan: MachinePlan,
): Promise<MachinePlan> {
  if (plan.status !== "machine" || !plan.action) return plan;
  const options = probeOptions(host);
  if (plan.action === "init")
    await host.prepareConnections?.(host.connectionsPath);
  if (plan.provider) options.env.CONTAINERS_MACHINE_PROVIDER = plan.provider;
  if (
    plan.action === "start" &&
    !(await isRootlessMachine(host, executable, options))
  )
    return { status: "unavailable" };
  const response = await runProvisionCommand(host, executable, {
    action: plan.action,
    options,
  });
  const updated = await inspectMachine(host, executable, probeOptions(host));
  const isConclusive =
    updated.status === "available" || updated.status === "conflict";
  if (didSucceed(response) || isConclusive) return updated;
  return { status: "unavailable" };
}

async function isRootlessMachine(
  { execute }: PodmanHost,
  executable: string,
  options: RunOptions,
) {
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
  return readOutput(rootful) === "false";
}

async function runProvisionCommand(
  { execute }: PodmanHost,
  executable: string,
  { action, options }: { action: "init" | "start"; options: RunOptions },
) {
  const command =
    action === "init"
      ? [executable, "machine", "init", "--rootful=false"]
      : [executable, "machine", "start"];
  const provisionOptions = {
    ...options,
    timeoutMs: PROVISION_TIMEOUT_MS,
    keepDescendantsOnSuccess: action === "start",
  };
  const response = await execute(
    [...command, "--update-connection=false", MACHINE_NAME],
    provisionOptions,
  );
  if (!isUnknownFlag(response, "--update-connection")) return response;
  return execute([...command, MACHINE_NAME], provisionOptions);
}
