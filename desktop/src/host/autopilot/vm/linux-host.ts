import { constants } from "node:fs";
import { open, readFile, readdir, readlink } from "node:fs/promises";
import {
  containerNamePattern,
  imageIdPattern,
  OWNER_LABEL,
  requirePodmanOutput,
  type LocalPodman,
} from "./podman";

const PROCESS_START_FIELD = 19;
const TCP_INODE_FIELD = 9;
const PID_PATTERN = /^[1-9]\d*$/;
const BOOT_ID_PATTERN = /^[a-f0-9-]{36}$/;
const START_TIME_PATTERN = /^\d+$/;
const CODEBUN_PEER_PROCESSES = /^codebun-/i;

export type ReadProcessStart = (pid: number) => Promise<string | undefined>;

export async function canOpenKvm() {
  try {
    const device = await open("/dev/kvm", constants.O_RDWR | constants.O_NONBLOCK);
    await device.close();
    return true;
  } catch {
    return false;
  }
}

export function parseProcessStart(stat: string) {
  const closingParenthesis = stat.lastIndexOf(")");
  const start = stat.slice(closingParenthesis + 2).split(/\s+/)[PROCESS_START_FIELD];
  if (closingParenthesis < 0 || !start || !START_TIME_PATTERN.test(start))
    throw new Error("Could not read process start time");
  return start;
}

export async function readLinuxProcessStart(pid: number) {
  const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!BOOT_ID_PATTERN.test(bootId)) throw new Error("Could not read Linux boot ID");
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return `${bootId}:${parseProcessStart(stat)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function getContainerOwner(pid: number, readStart: ReadProcessStart) {
  const start = await readStart(pid);
  if (!start) throw new Error("Could not identify Autopiloto host process");
  return `${pid}:${start}`;
}

export async function removeAbandonedContainers(podman: LocalPodman, readStart: ReadProcessStart) {
  const containers = await requirePodmanOutput(podman, [
    "ps", "--all", "--no-trunc", "--filter", `label=${OWNER_LABEL}`,
    "--format", `{{.ID}} {{.Names}} {{.Label "${OWNER_LABEL}"}}`,
  ]);
  for (const row of containers.split(/\r?\n/)) {
    const [id, name, owner] = row.split(/\s+/);
    if (!imageIdPattern.test(id) || !containerNamePattern.test(name) || !owner) continue;
    const separator = owner.indexOf(":");
    const pid = owner.slice(0, separator);
    const start = owner.slice(separator + 1);
    if (!PID_PATTERN.test(pid) || !Number.isSafeInteger(Number(pid)) || !start) continue;
    const current = await readStart(Number(pid)).catch(() => start);
    if (current !== start) await requirePodmanOutput(podman, ["rm", "--force", "--ignore", id]);
  }
}

async function readPortInodes(port: number) {
  const tables = await Promise.all([
    readFile("/proc/net/tcp", "utf8"),
    readFile("/proc/net/tcp6", "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    }),
  ]);
  const inodes = new Set<string>();
  for (const row of tables.join("\n").split("\n")) {
    const columns = row.trim().split(/\s+/);
    const localAddress = columns[1]?.split(":");
    if (localAddress && parseInt(localAddress[1], 16) === port)
      inodes.add(`socket:[${columns[TCP_INODE_FIELD]}]`);
  }
  return inodes;
}

async function isCodeBunPeerProcess(pid: string) {
  if (pid === String(process.pid)) return false;
  const name = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "");
  return CODEBUN_PEER_PROCESSES.test(name.trim());
}

async function processHasPortSocket(pid: string, inodes: Set<string>) {
  const directory = `/proc/${pid}/fd`;
  const descriptors = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const descriptor of descriptors) {
    const socket = await readlink(`${directory}/${descriptor}`).catch(() => "");
    if (inodes.has(socket)) return true;
  }
  return false;
}

export async function isCodeBunPeerPort(port: number) {
  try {
    const inodes = await readPortInodes(port);
    if (!inodes.size) return false;
    const processes = (await readdir("/proc")).filter((pid) => PID_PATTERN.test(pid));
    for (const pid of processes) {
      if (await isCodeBunPeerProcess(pid) && await processHasPortSocket(pid, inodes)) return true;
    }
    return false;
  } catch {
    return true;
  }
}
