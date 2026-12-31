import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import type { WindowIntent } from "../windows/window";
import { privateDirectory, watchExecutableReplacement } from "./activation-address";
import { listen, readLine, type Reply } from "./activation-server";

export { activationAddress, buildChannel, replacedOnDisk, watchExecutableReplacement } from "./activation-address";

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

interface ActivationRequest {
  address: string;
  uid: number;
  intent: WindowIntent;
}

interface ActivationOptions {
  requestId?: string;
  replaced?: () => boolean;
}

export async function activate(
  { address, uid, intent }: ActivationRequest,
  open: (intent: WindowIntent) => Promise<unknown>,
  { requestId = randomUUID(), replaced = watchExecutableReplacement() }: ActivationOptions = {},
): Promise<Activation> {
  privateDirectory(dirname(address), uid);
  const socket = `${address}.sock`;
  const body = JSON.stringify({ id: requestId, intent });
  const deadline = Date.now() + 35_000;
  let sent = false;
  while (Date.now() < deadline) {
    const release = lock(`${address}.lock`);
    if (release) return ownWindow({ socket, release, sent }, open, replaced);
    const { connected: isConnected, reply } = await forward(socket, body);
    if (!reply) sent ||= isConnected;
    else if (!reply.retry) return acceptReply(reply);
    await Bun.sleep(75);
  }
  throw new Error("CodeBun did not acknowledge the window request");
}

function acceptReply(reply: Reply): Activation {
  if (!reply.error) return { forwarded: true };
  throw new Error(reply.error);
}

async function ownWindow(
  { socket, release, sent }: { socket: string; release: () => void; sent: boolean },
  open: (intent: WindowIntent) => Promise<unknown>,
  replaced: () => boolean,
): Promise<Activation> {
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
    const close = await listen(socket, {
      open,
      replaced,
      handOver: () => void stop(true).catch(() => {}),
    });
    return { forwarded: false, stop: () => stop(false) };
  } catch (error) {
    release();
    throw error;
  }
}
