import { createServer, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { errorMessage } from "../../../../src/domain/types";
import { WindowClosingError, type WindowIntent } from "../windows/window";

export type Reply = { error?: string; retry?: true };

function isLaunchPath(candidate: unknown) {
  return candidate === undefined ||
    (typeof candidate === "string" && isAbsolute(candidate) && !candidate.includes("\0"));
}

function parseIntent(request: unknown): WindowIntent | undefined {
  if (!request || typeof request !== "object") return;
  const { welcome, workspace, launchDirectory } = request as WindowIntent;
  if (
    typeof welcome !== "boolean" ||
    !isLaunchPath(workspace) ||
    !isLaunchPath(launchDirectory)
  )
    return;
  return {
    welcome,
    ...(workspace !== undefined && { workspace }),
    ...(launchDirectory !== undefined && { launchDirectory }),
  };
}

function parseRequest(line: string) {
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
    return;
  return { id: request.id, intent };
}

export function readLine(socket: Socket, receive: (line: string) => void) {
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

interface WindowOwner {
  open: (intent: WindowIntent) => Promise<unknown>;
  replaced: () => boolean;
  handOver: () => void;
}

class WindowRequests {
  isHandingOver = false;
  private readonly receipts = new Map<
    string,
    { reply: Promise<Reply>; expiresAt: number }
  >();

  constructor(private readonly owner: WindowOwner) {}

  async replyTo(line: string): Promise<Reply> {
    const request = parseRequest(line);
    if (!request) return { error: "Invalid window request" };
    if (this.isHandingOver || this.owner.replaced()) {
      this.isHandingOver = true;
      return { retry: true };
    }
    this.forgetExpiredReceipts();
    const previous = this.receipts.get(request.id);
    if (previous) return previous.reply;
    if (this.receipts.size >= 1024) return { retry: true };
    return this.openOnce(request.id, request.intent);
  }

  private forgetExpiredReceipts() {
    const now = Date.now();
    for (const [id, receipt] of this.receipts)
      if (receipt.expiresAt < now) this.receipts.delete(id);
  }

  private openOnce(id: string, intent: WindowIntent) {
    const replyPromise = Promise.resolve()
      .then(() => this.owner.open(intent))
      .then(
        (): Reply => ({}),
        (error): Reply =>
          error instanceof WindowClosingError
            ? { retry: true }
            : { error: errorMessage(error) },
      );
    const receipt = { reply: replyPromise, expiresAt: Infinity };
    this.receipts.set(id, receipt);
    void replyPromise.then(() => {
      receipt.expiresAt = Date.now() + 60_000;
    });
    return replyPromise;
  }
}

function serveWindowRequest(socket: Socket, requests: WindowRequests, handOver: () => void) {
  socket.on("error", () => socket.destroy());
  socket.setTimeout(5_000, () => socket.destroy());
  readLine(socket, (line) => {
    void requests.replyTo(line).then((reply) => {
      if (!socket.destroyed)
        socket.end(JSON.stringify(reply) + "\n", () => {
          if (requests.isHandingOver) handOver();
        });
    });
  });
}

export async function listen(address: string, owner: WindowOwner) {
  const requests = new WindowRequests(owner);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serveWindowRequest(socket, requests, owner.handOver);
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
