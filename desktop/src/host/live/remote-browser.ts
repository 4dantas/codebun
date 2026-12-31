import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { liveViewport, type BrowserAction, type BrowserInput } from "../../../../src/ports/live-browser";
import { maxJpegCharacters } from "../../contracts/live-frame";
import { BrowserPage, type BrowserEndpoint } from "./browser-page";
import { LiveChrome } from "./chrome";

const connectionTimeoutMs = 10000;
const operationTimeoutMs = 35000;
const image = z.string().min(1).max(maxJpegCharacters);
const frameReply = z.object({
  width: z.literal(liveViewport.width),
  height: z.literal(liveViewport.height),
  jpeg: image.optional(),
  sequence: z.number().int().positive(),
});
export const workerPath = "/v1/browser";
const defaultDirectory = join(homedir(), ".config", "codebun", "live-browser");

export function browserCredentials(directory: string) {
  const read = (name: string) => readFileSync(join(directory, name));
  return { cert: read("cert.pem"), key: read("key.pem"), ca: read("ca.pem"), rejectUnauthorized: true };
}

export async function openConfiguredBrowser(directory = defaultDirectory, requireRemote = false): Promise<BrowserEndpoint> {
  let address: string;
  try {
    address = readFileSync(join(directory, "worker"), "utf8").trim();
  } catch (error) {
    if (requireRemote || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return new BrowserPage(await LiveChrome.launch());
  }
  const endpoint = workerAddress(address);
  endpoint.pathname = workerPath;
  return connectBrowser(endpoint, directory);
}

export function workerAddress(address: string) {
  const endpoint = new URL(address);
  const hasExtras = [endpoint.username, endpoint.password, endpoint.search, endpoint.hash].some(Boolean);
  if (endpoint.protocol !== "wss:" || endpoint.pathname !== "/" || hasExtras)
    throw new Error("Expected wss://host:port");
  return endpoint;
}

function connectBrowser(endpoint: URL, directory: string) {
  const BrowserSocket = WebSocket as typeof WebSocket & {
    new (url: URL, options: Bun.WebSocketOptions): WebSocket;
  };
  const socket = new BrowserSocket(endpoint, {
    tls: browserCredentials(directory),
    headers: { "X-CodeBun-Browser": "1" },
  });
  return new RemoteBrowser(socket).connect();
}

export abstract class RemoteBrowserActions {
  readonly remote = true;
  protected abstract waitForReply(timeoutMs: number, request: object): Promise<unknown>;

  async act(action: Exclude<BrowserAction, { type: "close" }>) {
    const reply = await this.waitForReply(operationTimeoutMs, { type: "act", action });
    return z.object({ jpeg: image }).parse(reply);
  }

  async dispatch(input: BrowserInput) {
    const reply = await this.waitForReply(operationTimeoutMs, { type: "input", input });
    z.object({ accepted: z.literal(true) }).parse(reply);
  }

  async frame(after?: number) {
    return frameReply.parse(await this.waitForReply(operationTimeoutMs, { type: "frame", after }));
  }
}

class RemoteBrowser extends RemoteBrowserActions implements BrowserEndpoint {
  private pending?: ReturnType<typeof Promise.withResolvers<unknown>>;
  private readonly lifetime = new AbortController();
  readonly ended = this.lifetime.signal;
  private disconnected = false;

  constructor(private readonly socket: WebSocket) {
    super();
    socket.onmessage = (event) => {
      try {
        const response = JSON.parse(event.data);
        if (response.error) this.pending?.reject(new Error("Remote browser action failed"));
        else this.pending?.resolve(response);
      } catch {
        this.close();
      }
    };
    socket.onclose = socket.onerror = () => this.close();
  }

  async connect() {
    this.socket.onopen = () => this.pending?.resolve(null);
    await this.waitForReply(connectionTimeoutMs);
    return this;
  }

  get closed() {
    return this.disconnected;
  }

  close() {
    if (this.disconnected) return;
    this.disconnected = true;
    this.lifetime.abort();
    this.pending?.reject(new Error("Remote browser disconnected. Check the address and certificates."));
    this.socket.close();
  }

  protected async waitForReply(timeoutMs: number, request?: object) {
    if (this.pending || this.disconnected) throw new Error("Remote browser unavailable");
    this.pending = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => this.close(), timeoutMs);
    try {
      if (request) this.socket.send(JSON.stringify(request));
      return await this.pending.promise;
    } finally {
      clearTimeout(timer);
      this.pending = undefined;
    }
  }

}
