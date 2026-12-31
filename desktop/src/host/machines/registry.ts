import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  MachineConnection,
  MachineReport,
  VirtualEnvironmentRequest,
} from "../../contracts/machines";
import { inspectPodmanPlatform } from "../execution/podman-platform";
import {
  configurationRoot,
  listMachines,
  machineDirectory,
} from "../execution/preferences";
import { workerAddress } from "../live/remote-browser";
import { connectionAddress } from "./address";
import { connectSsh } from "./ssh-setup";
import { checkClient, machineProblem } from "./probe";
import { invalidateSshConnection } from "./ssh-connections";
import { passwordReference, sshVault } from "./ssh-password";
import { sshAddress, machineName, PROFILE_FILE } from "./profiles";

const CLIENT_FILES = ["worker", "cert.pem", "key.pem", "ca.pem"];
const MAX_CLIENT_FILE_BYTES = 64 * 1024;
const PRIVATE_FILE = { mode: 0o600, flag: "wx" };
const pending = new Set<string>();

async function stageClient(source: string, directory: string) {
  for (const filename of CLIENT_FILES) {
    const path = join(source, filename);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.size > MAX_CLIENT_FILE_BYTES)
      throw new Error("Invalid client file");
    await writeFile(
      join(directory, filename),
      await readFile(path),
      PRIVATE_FILE,
    );
  }
  return workerAddress(
    (await readFile(join(directory, "worker"), "utf8")).trim(),
  ).origin;
}

function virtualNameKey(name: string) {
  return name.normalize("NFC").toLowerCase();
}

async function registerVirtualEnvironment(
  rawName: string,
  directory: string,
  root: string,
): Promise<MachineReport> {
  const parsed = machineName.safeParse(rawName);
  if (!parsed.success) return { status: "invalid" };
  const key = virtualNameKey(parsed.data);
  const digest = createHash("sha256").update(key).digest("hex");
  const reservation = join(root, ".virtual-" + digest);
  await writeFile(
    join(directory, PROFILE_FILE),
    JSON.stringify({ kind: "virtual", name: parsed.data }),
    PRIVATE_FILE,
  );
  await mkdir(join(root, "machines"), { recursive: true, mode: 0o700 });
  try {
    await mkdir(reservation, { mode: 0o700 });
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === "EEXIST")
      return { status: "duplicate" };
    throw failure;
  }
  try {
    const duplicate = listMachines(root).find(
      (machine) =>
        machine.kind === "virtual" && virtualNameKey(machine.name) === key,
    );
    if (duplicate) return { status: "duplicate", id: duplicate.id };
    const id = `virtual-${randomUUID()}`;
    await rename(directory, machineDirectory(id, root));
    return { status: "connected", id, browser: true };
  } finally {
    await rmdir(reservation);
  }
}

type RemoteConnection = MachineConnection & { kind: "ssh" | "tls" };

async function saveMachine(
  { kind, address, name, password }: RemoteConnection,
  directory: string,
  root: string,
) {
  const id = kind + "-" + randomUUID();
  await writeFile(
    join(directory, PROFILE_FILE),
    JSON.stringify({
      kind,
      address,
      name,
      authentication: password ? "password" : undefined,
    }),
    PRIVATE_FILE,
  );
  await mkdir(join(root, "machines"), { recursive: true, mode: 0o700 });
  const reference = passwordReference(id, address);
  if (password) {
    try {
      await sshVault.write(reference, password);
    } catch {
      return;
    }
  }
  try {
    await rename(directory, machineDirectory(id, root));
    return id;
  } catch (failure) {
    if (password) await sshVault.remove(reference);
    throw failure;
  }
}

function isValidPassword(password: unknown) {
  return password === undefined || (typeof password === "string" && !!password && !/[\r\n\0]/.test(password));
}

async function registerMachine(
  profile: RemoteConnection,
  directory: string,
  root: string,
): Promise<MachineReport> {
  const { kind, address, password } = profile;
  if (!isValidPassword(password)) return { status: "invalid" };
  const name = machineName.safeParse(profile.name?.trim() || address);
  if (!name.success) return { status: "invalid" };
  const key = join(root, kind) + address;
  if (pending.has(key)) return { status: "duplicate" };
  pending.add(key);
  try {
    return await connectAndSave({ ...profile, name: name.data }, directory, root);
  } finally {
    pending.delete(key);
  }
}

async function connectAndSave(
  profile: RemoteConnection,
  directory: string,
  root: string,
): Promise<MachineReport> {
  const { kind, address, password } = profile;
  const previous = listMachines(root).find(
    (machine) => machine.address === address && machine.kind === kind,
  );
  if (previous) return { status: "duplicate", id: previous.id };
  const report = await (
    kind === "ssh"
      ? connectSsh(
          password
            ? { address, readPassword: async () => password }
            : address,
          profile.prepareRuntime,
        )
      : checkClient(directory)
  ).catch(machineProblem);
  if (report.status !== "connected") return report;
  const id = await saveMachine(profile, directory, root);
  return id ? { ...report, id } : { status: "vaultUnavailable" };
}

type MachineInput =
  | MachineConnection
  | VirtualEnvironmentRequest
  | { client: string; name?: string };

export async function addMachine(
  input: MachineInput,
  root = configurationRoot,
): Promise<MachineReport> {
  let directory: string | undefined;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, ".pair-"));
    return await pairMachine(input, directory, root);
  } catch {
    return { status: "saveFailed" };
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

async function pairMachine(
  input: MachineInput,
  directory: string,
  root: string,
): Promise<MachineReport> {
  if ("kind" in input)
    return registerVirtualEnvironment(input.name, directory, root);
  if ("client" in input) return pairClient(input, directory, root);
  const address = connectionAddress(input);
  if (!address) return { status: "invalid" };
  return registerMachine(
    {
      kind: "ssh",
      address,
      name: input.name,
      password: input.password,
      prepareRuntime: input.prepareRuntime,
    },
    directory,
    root,
  );
}

async function pairClient(
  input: { client: string; name?: string },
  directory: string,
  root: string,
): Promise<MachineReport> {
  const address = await stageClient(input.client, directory).catch(
    () => undefined,
  );
  if (!address) return { status: "invalidClient" };
  return registerMachine(
    { kind: "tls", address, name: input.name },
    directory,
    root,
  );
}

export async function checkMachine(
  id: string,
  root = configurationRoot,
  prepareRuntime = false,
  inspectPlatform = inspectPodmanPlatform,
): Promise<MachineReport> {
  const machine = listMachines(root).find((entry) => entry.id === id);
  if (!machine) return { status: "invalid" };
  if (machine.kind === "virtual") {
    const platform = await inspectPlatform();
    return {
      status: "connected",
      id,
      browser: true,
      podman: platform.status === "available",
      executor: machine.configured === true,
    };
  }
  const directory = machineDirectory(id, root);
  try {
    invalidateSshConnection(directory);
    const destination = sshAddress(directory);
    const report = await (destination
      ? connectSsh(destination, prepareRuntime)
      : checkClient(directory));
    return { ...report, id };
  } catch (failure) {
    return { ...machineProblem(failure), id, checkedAt: Date.now() };
  }
}

export async function archiveMachine(
  id: string,
  isInUse: () => boolean,
  root = configurationRoot,
): Promise<MachineReport> {
  if (!listMachines(root).some((entry) => entry.id === id && entry.kind))
    return { status: "invalid" };
  const archive = join(root, "disconnected");
  try {
    await mkdir(archive, { recursive: true, mode: 0o700 });
    if (isInUse()) return { status: "inUse" };
    const directory = machineDirectory(id, root);
    invalidateSshConnection(directory);
    const destination = sshAddress(directory);
    const archived = join(archive, id);
    await rename(directory, archived);
    if (destination && typeof destination !== "string") {
      try {
        await sshVault.remove(passwordReference(id, destination.address));
      } catch (failure) {
        await rename(archived, directory);
        throw failure;
      }
    }
    return { status: "archived", id };
  } catch {
    return { status: "saveFailed" };
  }
}
