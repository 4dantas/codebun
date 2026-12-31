import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export function buildChannel(resources: string) {
  try {
    const { channel } = JSON.parse(
      readFileSync(join(resources, "version.json"), "utf8"),
    );
    if (channel === "stable" || channel === "canary") return channel;
  } catch {}
  return "dev";
}

interface ActivationUser {
  env: NodeJS.ProcessEnv;
  uid: number;
  platform?: NodeJS.Platform;
}

function graphicalSession(env: NodeJS.ProcessEnv) {
  return env.DISPLAY?.replace(/\.\d+$/, "") || env.WAYLAND_DISPLAY || env.XDG_SESSION_ID || "";
}

function canHoldSocket(runtime: string, uid: number, key: string) {
  return isAbsolute(runtime) && join(runtime, `codebun-${uid}`, key).length < 95 && isPrivate(runtime, uid);
}

export function activationAddress(
  state: string,
  channel: string,
  { env, uid, platform = process.platform }: ActivationUser,
) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const runtime = platform === "linux" ? env.XDG_RUNTIME_DIR : undefined;
  const display = platform === "linux" ? graphicalSession(env) : "";
  const scope = [uid, runtime, display, channel, realpathSync(state)];
  const key = createHash("sha256")
    .update(JSON.stringify(scope))
    .digest("hex")
    .slice(0, 32);
  const local = runtime && canHoldSocket(runtime, uid, key) ? runtime : "/tmp";
  return join(local, `codebun-${uid}`, key);
}

export function replacedOnDisk(
  running = "/proc/self/exe",
  path = process.execPath,
) {
  let self;
  try {
    self = statSync(running);
  } catch {
    return false;
  }
  const now = statSync(path, { throwIfNoEntry: false });
  return !now || now.ino !== self.ino || now.dev !== self.dev;
}

type FileStats = NonNullable<ReturnType<typeof statSync>>;

function isSameFileVersion(current: FileStats, initial: FileStats) {
  const isSameFile = current.ino === initial.ino && current.dev === initial.dev;
  return isSameFile && current.size === initial.size && current.mtimeMs === initial.mtimeMs;
}

export function watchExecutableReplacement(
  path = process.execPath,
  platform = process.platform,
) {
  if (platform === "linux") return () => replacedOnDisk("/proc/self/exe", path);
  const initial = statSync(path, { throwIfNoEntry: false });
  return () => {
    if (!initial) return false;
    const current = statSync(path, { throwIfNoEntry: false });
    return !current || !isSameFileVersion(current, initial);
  };
}

function isPrivate(path: string, uid: number) {
  const socketStats = lstatSync(path, { throwIfNoEntry: false });
  return (
    !!socketStats &&
    socketStats.isDirectory() &&
    socketStats.uid === uid &&
    (socketStats.mode & 0o777) === 0o700
  );
}

export function privateDirectory(path: string, uid: number) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!isPrivate(path, uid))
    throw new Error(`Unsafe CodeBun activation directory: ${path}`);
}
