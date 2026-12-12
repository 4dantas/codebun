import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { errorMessage } from "../../../../src/domain/types";
import { WindowClosingError, type WindowIntent } from "../windows/window";

export function buildChannel(resources: string) {
  try {
    const { channel } = JSON.parse(
      readFileSync(join(resources, "version.json"), "utf8"),
    );
    if (channel === "stable" || channel === "canary") return channel;
  } catch {}
  return "dev";
}

export function activationAddress(
  state: string,
  channel: string,
  env: NodeJS.ProcessEnv,
  uid: number,
  platform = process.platform,
) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const runtime = platform === "linux" ? env.XDG_RUNTIME_DIR : undefined;
  const display =
    platform === "linux"
      ? env.DISPLAY?.replace(/\.\d+$/, "") ||
        env.WAYLAND_DISPLAY ||
        env.XDG_SESSION_ID ||
        ""
      : "";
  const scope = [uid, runtime, display, channel, realpathSync(state)];
  const key = createHash("sha256")
    .update(JSON.stringify(scope))
    .digest("hex")
    .slice(0, 32);
  const local =
    runtime &&
    isAbsolute(runtime) &&
    join(runtime, `codebun-${uid}`, key).length < 95 &&
    isPrivate(runtime, uid)
      ? runtime
      : "/tmp";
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

export function watchExecutableReplacement(
  path = process.execPath,
  platform = process.platform,
) {
  if (platform === "linux") return () => replacedOnDisk("/proc/self/exe", path);
  const initial = statSync(path, { throwIfNoEntry: false });
  return () => {
    if (!initial) return false;
    const current = statSync(path, { throwIfNoEntry: false });
    return (
      !current || current.ino !== initial.ino || current.dev !== initial.dev ||
      current.size !== initial.size || current.mtimeMs !== initial.mtimeMs
    );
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

function privateDirectory(path: string, uid: number) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!isPrivate(path, uid))
    throw new Error(`Unsafe CodeBun activation directory: ${path}`);
}

function lock(path: string) {
  const db = new Database(path, { create: true });
  try {
    db.exec("BEGIN IMMEDIATE");
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    return undefined;
  }
}

function parseIntent(request: unknown): WindowIntent | undefined {
  if (!request || typeof request !== "object") return;
  const { welcome, workspace, launchDirectory } = request as WindowIntent;
  const path = (arg: unknown) =>
    arg === undefined ||
    (typeof arg === "string" && isAbsolute(arg) && !arg.includes("\0"));
  if (
    typeof welcome !== "boolean" ||
    !path(workspace) ||
    !path(launchDirectory)
  )
    return;
  return {
    welcome,
    ...(workspace !== undefined && { workspace }),
    ...(launchDirectory !== undefined && { launchDirectory }),
  };
}

type Reply = { error?: string; retry?: true };

function readLine(socket: Socket, receive: (line: string) => void) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 16_384) {
      socket.destroy();
      return;
    }
    const index = buffer.indexOf("\n");
    if (index < 0) return;
    socket.removeAllListeners("data");
    receive(buffer.slice(0, index));
  });
}

async function listen(
  address: string,
  open: (intent: WindowIntent) => Promise<unknown>,
  replaced: () => boolean,
  handOver: () => void,
) {
  let isHandingOver = false;
  const requests = new Map<
    string,
    { reply: Promise<Reply>; expiresAt: number }
  >();
  const replyTo = async (line: string): Promise<Reply> => {
    let request: { id?: unknown; intent?: unknown } | undefined;
    try {
      request = JSON.parse(line);
    } catch {}
    const intent = parseIntent(request?.intent);
    if (
      typeof request?.id !== "string" ||
      !/^[0-9a-f-]{36}$/.test(request.id) ||
      !intent
    )
      return { error: "Invalid window request" };
    if (isHandingOver || replaced()) {
      isHandingOver = true;
      return { retry: true };
    }
    const now = Date.now();
    for (const [id, receipt] of requests)
      if (receipt.expiresAt < now) requests.delete(id);
    const previous = requests.get(request.id);
    if (previous) return previous.reply;
    if (requests.size >= 1024) return { retry: true };
    const replyPromise = Promise.resolve()
      .then(() => open(intent))
      .then(
        (): Reply => ({}),
        (error): Reply =>
          error instanceof WindowClosingError
            ? { retry: true }
            : { error: errorMessage(error) },
      );
    const receipt = { reply: replyPromise, expiresAt: Infinity };
    requests.set(request.id, receipt);
    void replyPromise.then(() => {
      receipt.expiresAt = Date.now() + 60_000;
    });
    return replyPromise;
  };

  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5_000, () => socket.destroy());
    readLine(socket, (line) => {
      void replyTo(line).then((reply) => {
        if (!socket.destroyed)
          socket.end(JSON.stringify(reply) + "\n", () => {
            if (isHandingOver) handOver();
          });
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  return (graceful = false) =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      if (!graceful) for (const socket of sockets) socket.destroy();
    });
}

function forward(address: string, body: string) {
  return new Promise<{ connected: boolean; reply?: Reply }>(
    (resolve, reject) => {
      const socket = createConnection(address);
      let isConnected = false;
      const timeout = setTimeout(() => socket.destroy(), 5_000);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        clearTimeout(timeout);
        resolve({ connected: isConnected });
      });
      socket.once("connect", () => {
        isConnected = true;
        socket.write(body + "\n");
      });
      readLine(socket, (line) => {
        try {
          const reply = JSON.parse(line);
          if (!reply || typeof reply !== "object") throw new Error();
          resolve({ connected: isConnected, reply });
        } catch {
          reject(new Error("CodeBun refused the window request"));
        } finally {
          socket.destroy();
        }
      });
    },
  );
}

type Activation =
  { forwarded: true } | { forwarded: false; stop(): Promise<void> };

export async function activate(
  address: string,
  uid: number,
  intent: WindowIntent,
  open: (intent: WindowIntent) => Promise<unknown>,
  requestId = randomUUID(),
  replaced = watchExecutableReplacement(),
): Promise<Activation> {
  privateDirectory(dirname(address), uid);
  const socket = `${address}.sock`;
  const body = JSON.stringify({ id: requestId, intent });
  const deadline = Date.now() + 35_000;
  let sent = false;
  while (Date.now() < deadline) {
    const release = lock(`${address}.lock`);
    if (release) {
      try {
        if (sent)
          throw new Error(
            "CodeBun closed before acknowledging the window request",
          );
        rmSync(socket, { force: true });
        let stopping: Promise<void> | undefined;
        const stop = (graceful: boolean) =>
          (stopping ??= close(graceful)
            .then(() => rmSync(socket, { force: true }))
            .finally(release));
        const close = await listen(
          socket,
          open,
          replaced,
          () => void stop(true).catch(() => {}),
        );
        return { forwarded: false, stop: () => stop(false) };
      } catch (error) {
        release();
        throw error;
      }
    }
    const { connected: isConnected, reply } = await forward(socket, body);
    if (!reply) sent ||= isConnected;
    else if (!reply.retry) {
      if (!reply.error) return { forwarded: true };
      throw new Error(reply.error);
    }
    await Bun.sleep(75);
  }
  throw new Error("CodeBun did not acknowledge the window request");
}
