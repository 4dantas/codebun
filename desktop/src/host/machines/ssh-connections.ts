import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SshDestination } from "./ssh-password";

const CONTROL_IDLE_SECONDS = 60;
const MAX_SOCKET_PATH_BYTES = 88;
const processKey = randomBytes(32);
const sockets = new Map<string, { path: string; identity: string }>();
let directory: string | undefined;

function controlDirectory() {
  if (directory) return directory;
  const root = process.platform === "darwin" ? "/tmp" : tmpdir();
  const parent = Buffer.byteLength(root) > 30 ? "/tmp" : root;
  const created = mkdtempSync(join(parent, "codebun-ssh-"));
  directory = created;
  process.once("exit", () => {
    try {
      rmSync(created, { recursive: true, force: true });
    } catch {}
  });
  return created;
}

function fileVersion(path: string) {
  const file = statSync(path, { throwIfNoEntry: false });
  return file && [file.ino, file.size, file.ctimeMs];
}

function identityVersion(address: string, password?: string) {
  const home = join(homedir(), ".ssh");
  const identity = [
    address,
    process.env.SSH_AUTH_SOCK,
    password !== undefined,
    fileVersion(home),
    fileVersion(join(home, "config")),
    fileVersion(join(home, "known_hosts")),
    fileVersion("/etc/ssh/ssh_config"),
  ];
  return createHmac("sha256", processKey)
    .update(JSON.stringify(identity))
    .update(password ?? "")
    .digest("hex");
}

export function hasSharedConnection(destination: SshDestination) {
  return (
    typeof destination !== "string" &&
    !!destination.profile &&
    sockets.has(destination.profile)
  );
}

export function invalidateSshConnection(profile: string) {
  const previous = sockets.get(profile);
  sockets.delete(profile);
  if (previous) {
    try {
      rmSync(previous.path, { force: true });
    } catch {}
  }
}

export function sharedControlPath(
  destination: SshDestination,
  password?: string,
) {
  if (
    process.platform === "win32" ||
    typeof destination === "string" ||
    !destination.profile
  )
    return;
  const { profile, address } = destination;
  try {
    const identity = identityVersion(address, password);
    const current = sockets.get(profile);
    if (current?.identity === identity) return current.path;
    invalidateSshConnection(profile);
    const path = join(controlDirectory(), randomUUID());
    if (Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES || /[%\s]/.test(path))
      return;
    sockets.set(profile, { identity, path });
    return path;
  } catch {
    invalidateSshConnection(profile);
    return;
  }
}

export function controlOptions(path?: string) {
  return path
    ? [
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPersist=" + CONTROL_IDLE_SECONDS,
        "-o",
        "ControlPath=" + path,
      ]
    : ["-o", "ControlMaster=no", "-o", "ControlPath=none"];
}
