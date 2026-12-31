import { readdirSync, readFileSync, readlinkSync } from "node:fs";

const TCP_LISTEN_STATE = "0A";
const MAX_TCP_PORT = 65535;
const SOCKET_LINK = /^socket:\[(\d+)\]$/;

function mightHaveDisappeared(failure: unknown) {
  return (failure as NodeJS.ErrnoException).code === "ENOENT";
}

function tcpListeners(port: number, path: string) {
  let table: string;
  try {
    table = readFileSync(path, "utf8");
  } catch (failure) {
    if (path.endsWith("tcp6") && mightHaveDisappeared(failure)) return [];
    throw failure;
  }
  return table.split("\n").flatMap((line) => {
    const [, localAddress, , state, , , , , , inode] = line.trim().split(/\s+/);
    if (state !== TCP_LISTEN_STATE || !localAddress || !inode) return [];
    const localPort = Number.parseInt(localAddress.split(":")[1]!, 16);
    return localPort === port ? [inode] : [];
  });
}

function ownsListener(descriptor: string, listeners: Set<string>) {
  try {
    const inode = SOCKET_LINK.exec(readlinkSync(`/proc/self/fd/${descriptor}`))?.[1];
    return inode !== undefined && listeners.has(inode);
  } catch (failure) {
    if (mightHaveDisappeared(failure)) return false;
    throw failure;
  }
}

export function isCodeBunPort(port: number) {
  if (process.platform !== "linux" || !Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) return false;
  try {
    const listeners = new Set([
      ...tcpListeners(port, "/proc/self/net/tcp"),
      ...tcpListeners(port, "/proc/self/net/tcp6"),
    ]);
    return listeners.size > 0 && readdirSync("/proc/self/fd").some((descriptor) => ownsListener(descriptor, listeners));
  } catch {
    return true;
  }
}
